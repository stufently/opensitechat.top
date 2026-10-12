import { createHmac, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import { memberTx, audit } from "./service.js";
import { assertNotificationId } from "../notifications/preferences.js";
function safe(row: any) {
  return {
    id: row.id as string,
    issuer_membership_id: row.issuer_membership_id as string,
    target_membership_id: row.target_membership_id as string,
    expires_at: row.expires_at.toISOString() as string,
  };
}
export class OwnershipService {
  constructor(
    private pool: Pool,
    private config: { hashingKey: string },
  ) {
    if (config.hashingKey.length < 32) throw Error("Invalid token hashing key");
  }
  private hash(token: string) {
    return createHmac("sha256", this.config.hashingKey)
      .update(token)
      .digest("hex");
  }
  request(actor: Member, input: { target_membership_id: string }) {
    if (!input || Object.keys(input).some((k) => k !== "target_membership_id"))
      throw new DomainError(422, "INVALID_OWNERSHIP_TRANSFER");
    assertNotificationId(input.target_membership_id);
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        requireRole(current, "owner");
        const target = (
          await tx.query(
            "SELECT * FROM memberships WHERE id=$1 AND state='active' FOR UPDATE",
            [input.target_membership_id],
          )
        ).rows[0];
        if (!target) throw new DomainError(404, "NOT_FOUND");
        if (target.id === current.membershipId || target.role === "owner")
          throw new DomainError(409, "INVALID_OWNERSHIP_TRANSFER");
        await tx.query(
          "UPDATE ownership_transfers SET revoked_at=now() WHERE consumed_at IS NULL AND revoked_at IS NULL",
        );
        const token = `osc_owner_${randomBytes(32).toString("base64url")}`;
        const row = (
          await tx.query(
            "INSERT INTO ownership_transfers(workspace_id,issuer_membership_id,target_membership_id,target_role,target_barrier,token_hash) SELECT $1,$2,id,role,updated_at,$4 FROM memberships WHERE id=$3 RETURNING *",
            [
              current.workspaceId,
              current.membershipId,
              target.id,
              this.hash(token),
            ],
          )
        ).rows[0];
        await audit(tx, current, "ownership.requested", row.id);
        return { ...safe(row), token };
      },
      true,
    );
  }
  list(actor: Member) {
    return memberTx(this.pool, actor, async (tx, current) => {
      return (
        await tx.query(
          "SELECT * FROM ownership_transfers WHERE consumed_at IS NULL AND revoked_at IS NULL AND expires_at>clock_timestamp() AND ($1='owner' OR target_membership_id=$2) ORDER BY created_at DESC",
          [current.role, current.membershipId],
        )
      ).rows.map(safe);
    });
  }
  revoke(actor: Member, id: string) {
    assertNotificationId(id);
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        requireRole(current, "owner");
        const row = (
          await tx.query(
            "UPDATE ownership_transfers SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1 AND consumed_at IS NULL RETURNING id",
            [id],
          )
        ).rows[0];
        if (!row) throw new DomainError(404, "NOT_FOUND");
        await audit(tx, current, "ownership.revoked", id);
        return { id, revoked: true };
      },
      true,
    );
  }
  accept(actor: Member, input: { token: string }) {
    if (
      !input ||
      Object.keys(input).some((k) => k !== "token") ||
      typeof input.token !== "string" ||
      !/^osc_owner_[A-Za-z0-9_-]{43}$/.test(input.token)
    )
      throw new DomainError(404, "NOT_FOUND");
    // Acceptance grants only the role authorized by this target-bound one-use token.
    // Load the actual role even for a stale caller so accepted-token replay stays explicit.
    return memberTx(
      this.pool,
      { ...actor, role: "owner" },
      async (tx, current) => {
        const row = (
          await tx.query(
            "SELECT *,expires_at>clock_timestamp() AS live FROM ownership_transfers WHERE token_hash=$1 AND target_membership_id=$2 FOR UPDATE",
            [this.hash(input.token), current.membershipId],
          )
        ).rows[0];
        if (!row) throw new DomainError(404, "NOT_FOUND");
        if (row.consumed_at)
          throw new DomainError(409, "OWNERSHIP_TRANSFER_USED");
        const issuer = (
          await tx.query(
            "SELECT id FROM memberships WHERE id=$1 AND role='owner' AND state='active' FOR UPDATE",
            [row.issuer_membership_id],
          )
        ).rows[0];
        const target = (
          await tx.query(
            "SELECT m.role=t.target_role AND m.updated_at=t.target_barrier AS current FROM memberships m JOIN ownership_transfers t ON t.target_membership_id=m.id WHERE m.id=$1 AND t.id=$2 FOR UPDATE OF m",
            [current.membershipId, row.id],
          )
        ).rows[0];
        if (row.revoked_at || !row.live || !issuer || !target.current)
          throw new DomainError(409, "OWNERSHIP_TRANSFER_INVALID");
        await tx.query(
          "UPDATE memberships SET role='owner',updated_at=now() WHERE id=$1",
          [current.membershipId],
        );
        await tx.query(
          "UPDATE memberships SET role='admin',updated_at=now() WHERE id=$1",
          [row.issuer_membership_id],
        );
        await tx.query(
          "UPDATE ownership_transfers SET consumed_at=now() WHERE id=$1",
          [row.id],
        );
        await audit(tx, current, "ownership.accepted", row.id);
        return {
          id: row.id as string,
          owner_membership_id: current.membershipId,
          previous_owner_membership_id: row.issuer_membership_id as string,
        };
      },
      true,
    );
  }
}
