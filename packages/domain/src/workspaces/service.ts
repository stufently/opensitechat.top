import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import {
  withTenant,
  type TenantTx,
  type TenantIsolation,
} from "../../../db/src/tenant-transaction.js";
export async function memberTx<T>(
  pool: Pool,
  actor: Member,
  fn: (tx: TenantTx, current: Member) => Promise<T>,
  workspaceLock = false,
  isolation: TenantIsolation = "read committed",
) {
  return withTenant(
    pool,
    actor.workspaceId,
    async (tx) => {
      if (workspaceLock)
        await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
          actor.workspaceId,
        ]);
      const row = (
        await tx.query(
          "SELECT m.* FROM memberships m JOIN workspaces w ON w.id=m.workspace_id WHERE m.id=$1 AND m.user_id=$2 AND m.state='active'AND w.lifecycle='active'",
          [actor.membershipId, actor.userId],
        )
      ).rows[0];
      if (!row) throw new DomainError(404, "NOT_FOUND");
      const rank = { agent: 0, admin: 1, owner: 2 };
      if (rank[row.role as Member["role"]] > rank[actor.role])
        throw new DomainError(409, "MEMBERSHIP_CHANGED");
      return fn(tx, { ...actor, role: row.role });
    },
    isolation,
  );
}
export async function audit(
  tx: TenantTx,
  actor: Member,
  action: string,
  resourceId?: string,
) {
  await tx.query(
    "INSERT INTO audit_events(workspace_id,actor_ref,action,resource_id)VALUES($1,$2,$3,$4)",
    [
      tx.workspaceId,
      JSON.stringify({
        user_id: actor.userId,
        membership_id: actor.membershipId,
      }),
      action,
      resourceId ?? null,
    ],
  );
}
export class WorkspacesService {
  constructor(private pool: Pool) {}
  async changeMembership(
    actor: Member,
    id: string,
    input: {
      role?: "owner" | "admin" | "agent";
      state?: "active" | "suspended";
    },
  ) {
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        requireRole(a, "admin");
        const target = (
          await tx.query("SELECT * FROM memberships WHERE id=$1 FOR UPDATE", [
            id,
          ])
        ).rows[0];
        if (!target) throw new DomainError(404, "NOT_FOUND");
        if (target.role === "owner") {
          requireRole(a, "owner");
          if (
            (input.role && input.role !== "owner") ||
            input.state === "suspended"
          ) {
            const count = (
              await tx.query(
                "SELECT count(*) FROM memberships WHERE role='owner' AND state='active'",
              )
            ).rows[0].count;
            if (Number(count) <= 1) throw new DomainError(409, "LAST_OWNER");
          }
        }
        if (input.role === "owner" && target.role !== "owner")
          throw new DomainError(409, "OWNERSHIP_TRANSFER_REQUIRED");
        const row = (
          await tx.query(
            "UPDATE memberships SET role=COALESCE($2,role),state=COALESCE($3,state),updated_at=now()WHERE id=$1 RETURNING id,user_id,role,state",
            [id, input.role ?? null, input.state ?? null],
          )
        ).rows[0];
        await audit(tx, a, "membership.changed", id);
        return row;
      },
      true,
    );
  }
  async removeMembership(actor: Member, id: string) {
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        requireRole(a, "admin");
        const target = (
          await tx.query("SELECT * FROM memberships WHERE id=$1", [id])
        ).rows[0];
        if (!target) throw new DomainError(404, "NOT_FOUND");
        if (target.role === "owner") {
          requireRole(a, "owner");
          if (
            Number(
              (
                await tx.query(
                  "SELECT count(*)FROM memberships WHERE role='owner'AND state='active'",
                )
              ).rows[0].count,
            ) <= 1
          )
            throw new DomainError(409, "LAST_OWNER");
        }
        await tx.query(
          "UPDATE memberships SET state='suspended',available=false WHERE id=$1",
          [id],
        );
        await audit(tx, a, "membership.removed", id);
      },
      true,
    );
  }
  async invite(
    actor: Member,
    input: { email: string; role: "admin" | "agent" },
  ) {
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        requireRole(a, "admin");
        const email = input.email.trim().toLowerCase();
        if (
          (
            await tx.query(
              "SELECT public.quota_staff_email_occupied($1) AS occupied",
              [email],
            )
          ).rows[0]?.occupied ||
          (
            await tx.query(
              "SELECT id FROM invitations WHERE lower(email)=$1 AND accepted_at IS NULL AND expires_at>now()",
              [email],
            )
          ).rowCount
        )
          throw new DomainError(409, "INVITATION_EXISTS");
        const token = `${a.workspaceId}.${randomBytes(32).toString("base64url")}`,
          hash = createHash("sha256").update(token).digest("hex");
        const row = (
          await tx.query(
            "INSERT INTO invitations(workspace_id,email,role,token_hash,expires_at,invited_by)VALUES($1,$2,$3,$4,now()+interval'7 days',$5)RETURNING id",
            [a.workspaceId, email, input.role, hash, a.membershipId],
          )
        ).rows[0];
        await audit(tx, a, "invitation.created", row.id);
        return { id: row.id, token };
      },
      true,
    );
  }
  async reissueInvite(actor: Member, id: string) {
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        requireRole(a, "owner");
        const invitation = (
          await tx.query("SELECT * FROM invitations WHERE id=$1 FOR UPDATE", [
            id,
          ])
        ).rows[0];
        if (!invitation) throw new DomainError(404, "NOT_FOUND");
        if (invitation.accepted_at)
          throw new DomainError(409, "INVITATION_INVALID");
        const token = `${a.workspaceId}.${randomBytes(32).toString("base64url")}`;
        const hash = createHash("sha256").update(token).digest("hex");
        await tx.query(
          "UPDATE invitations SET token_hash=$2,invited_by=$3,expires_at=CASE WHEN expires_at>now() THEN expires_at ELSE now()+interval '7 days' END WHERE id=$1",
          [id, hash, a.membershipId],
        );
        await audit(tx, a, "invitation.reissued", id);
        return { id, token };
      },
      true,
    );
  }
  async acceptInvite(userId: string, email: string, token: string) {
    const workspace = token.split(".")[0]!;
    if (!/^[0-9a-f-]{36}$/i.test(workspace))
      throw new DomainError(400, "INVITATION_INVALID");
    return withTenant(this.pool, workspace, async (tx) => {
      const state = (
        await tx.query(
          "SELECT lifecycle FROM workspaces WHERE id=$1 FOR UPDATE",
          [workspace],
        )
      ).rows[0];
      if (state?.lifecycle !== "active")
        throw new DomainError(404, "NOT_FOUND");
      if (
        !(
          await tx.query(
            "SELECT public.quota_authenticated_invitee($1,$2) AS allowed",
            [userId, email],
          )
        ).rows[0]?.allowed
      )
        throw new DomainError(403, "EMAIL_VERIFICATION_REQUIRED");
      const hash = createHash("sha256").update(token).digest("hex");
      const row = (
        await tx.query(
          "SELECT *,(expires_at>now() AND accepted_at IS NULL AND EXISTS(SELECT 1 FROM memberships m WHERE m.id=invitations.invited_by AND m.workspace_id=invitations.workspace_id AND m.state='active' AND m.role IN('owner','admin'))) AS admissible FROM invitations WHERE token_hash=$1 FOR UPDATE",
          [hash],
        )
      ).rows[0];
      if (
        !row ||
        row.admissible !== true ||
        row.email.toLowerCase() !== email.trim().toLowerCase()
      )
        throw new DomainError(409, "INVITATION_INVALID");
      await tx.query("UPDATE invitations SET accepted_at=now()WHERE id=$1", [
        row.id,
      ]);
      await tx.query(
        "INSERT INTO memberships(workspace_id,user_id,role)VALUES($1,$2,$3)ON CONFLICT(workspace_id,user_id)DO UPDATE SET state='active',role=CASE WHEN memberships.role='owner' AND memberships.state='active' THEN'owner'ELSE EXCLUDED.role END",
        [workspace, userId, row.role],
      );
      return { workspace_id: workspace };
    });
  }
  async createSite(
    actor: Member,
    input: { name: string; origin?: string; default_locale?: "en" | "ru" },
  ) {
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        requireRole(a, "admin");
        const row = (
          await tx.query(
            "INSERT INTO sites(workspace_id,name,default_locale)VALUES($1,$2,$3)RETURNING *",
            [a.workspaceId, input.name, input.default_locale ?? "en"],
          )
        ).rows[0];
        if (input.origin) {
          let url: URL;
          try {
            url = new URL(input.origin);
          } catch {
            throw new DomainError(422, "INVALID_ORIGIN");
          }
          if (
            !["http:", "https:"].includes(url.protocol) ||
            url.username ||
            url.password ||
            url.pathname !== "/" ||
            url.search ||
            url.hash
          )
            throw new DomainError(422, "INVALID_ORIGIN");
          await tx.query(
            "INSERT INTO site_origins(workspace_id,site_id,origin,verified_at)VALUES($1,$2,$3,$4)",
            [
              a.workspaceId,
              row.id,
              url.origin,
              a.workspaceId && url.hostname === "localhost" ? new Date() : null,
            ],
          );
        }
        await audit(tx, a, "site.created", row.id);
        return row;
      },
      true,
    );
  }
}
