import { createHmac, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import {
  API_TOKEN_SCOPES,
  type APITokenScope,
} from "../../../contracts/src/integrations.js";
import { memberTx, audit } from "../workspaces/service.js";
function validId(id: string) {
  if (
    typeof id !== "string" ||
    !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)
  )
    throw new DomainError(422, "INVALID_API_TOKEN");
}
export class APITokensService {
  constructor(
    private pool: Pool,
    private authPool: Pool,
    private config: { hashingKey: string },
  ) {
    if (!config.hashingKey || config.hashingKey.length < 32)
      throw new Error("Invalid token hashing key");
  }
  private hash(token: string) {
    return createHmac("sha256", this.config.hashingKey)
      .update(token)
      .digest("hex");
  }
  async issue(
    actor: Member,
    input: { name: string; scopes: APITokenScope[]; expires_in_days?: number },
  ) {
    if (
      !input ||
      Object.keys(input).some(
        (k) => !["name", "scopes", "expires_in_days"].includes(k),
      ) ||
      typeof input.name !== "string" ||
      !input.name.trim() ||
      [...input.name].length > 120 ||
      [...input.name].some(
        (c) => c.codePointAt(0)! < 32 || c.codePointAt(0) === 127,
      ) ||
      !Array.isArray(input.scopes) ||
      input.scopes.length < 1 ||
      input.scopes.length > 7 ||
      new Set(input.scopes).size !== input.scopes.length ||
      input.scopes.some((s) => !API_TOKEN_SCOPES.includes(s)) ||
      !Number.isInteger(input.expires_in_days ?? 90) ||
      (input.expires_in_days ?? 90) < 1 ||
      (input.expires_in_days ?? 90) > 365
    )
      throw new DomainError(422, "INVALID_API_TOKEN");
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        requireRole(current, "admin");
        if (
          !(
            await tx.query("SELECT api_token_issuer_factor_current($1) AS ok", [
              current.membershipId,
            ])
          ).rows[0].ok
        )
          throw new DomainError(403, "TOTP_REQUIRED");
        const token = `osc_api_${randomBytes(32).toString("base64url")}`;
        const row = (
          await tx.query(
            "INSERT INTO api_tokens(workspace_id,issuer_membership_id,issuer_user_id,name,token_hash,scopes,expires_at)VALUES($1,$2,$3,$4,$5,$6,now()+$7*interval'1 day')RETURNING id,scopes,expires_at",
            [
              current.workspaceId,
              current.membershipId,
              current.userId,
              input.name.trim(),
              this.hash(token),
              input.scopes,
              input.expires_in_days ?? 90,
            ],
          )
        ).rows[0];
        await audit(tx, current, "api_token.created", row.id);
        return {
          id: row.id,
          token,
          scopes: row.scopes as APITokenScope[],
          expires_at: row.expires_at.toISOString() as string,
        };
      },
      true,
    );
  }
  async list(actor: Member) {
    return memberTx(this.pool, actor, async (tx, current) => {
      requireRole(current, "admin");
      return (
        await tx.query(
          "SELECT id,name,scopes,issuer_membership_id,created_at,expires_at,revoked_at FROM api_tokens ORDER BY created_at DESC,id LIMIT 100",
        )
      ).rows.map((r) => ({
        ...r,
        created_at: r.created_at.toISOString(),
        expires_at: r.expires_at.toISOString(),
        revoked_at: r.revoked_at?.toISOString() ?? null,
      }));
    });
  }
  async revoke(actor: Member, id: string) {
    validId(id);
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        requireRole(current, "admin");
        const row = (
          await tx.query(
            "UPDATE api_tokens SET revoked_at=COALESCE(revoked_at,now())WHERE id=$1 RETURNING id,revoked_at",
            [id],
          )
        ).rows[0];
        if (!row) throw new DomainError(404, "NOT_FOUND");
        await audit(tx, current, "api_token.revoked", id);
        return {
          id: row.id,
          revoked_at: row.revoked_at.toISOString() as string,
        };
      },
      true,
    );
  }
  async authenticate(
    raw: string,
    workspaceId: string,
    requiredScope: APITokenScope,
  ): Promise<Member> {
    if (
      typeof raw !== "string" ||
      !/^osc_api_[A-Za-z0-9_-]{43}$/.test(raw) ||
      typeof workspaceId !== "string" ||
      !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(workspaceId) ||
      !API_TOKEN_SCOPES.includes(requiredScope)
    )
      throw new DomainError(401, "INVALID_API_TOKEN");
    const found = (
      await this.authPool.query(
        "SELECT t.id,t.workspace_id,t.issuer_membership_id,t.issuer_user_id,m.role FROM auth_api_token_lookup t JOIN auth_workspace_memberships m ON m.workspace_id=t.workspace_id AND m.id=t.issuer_membership_id AND m.user_id=t.issuer_user_id WHERE t.token_hash=$1 AND t.workspace_id=$2 AND t.revoked_at IS NULL AND t.expires_at>clock_timestamp() AND m.state='active' AND m.lifecycle='active' AND m.role IN('owner','admin')",
        [this.hash(raw), workspaceId],
      )
    ).rows[0];
    if (!found) throw new DomainError(401, "INVALID_API_TOKEN");
    const actor: Member = {
      kind: "member",
      workspaceId,
      userId: found.issuer_user_id,
      membershipId: found.issuer_membership_id,
      role: found.role,
    };
    try {
      return await memberTx(this.pool, actor, async (tx, current) => {
        if (current.role === "agent")
          throw new DomainError(401, "INVALID_API_TOKEN");
        const row = (
          await tx.query(
            "SELECT scopes FROM api_tokens WHERE id=$1 AND token_hash=$2 AND issuer_membership_id=$3 AND issuer_user_id=$4 AND revoked_at IS NULL AND expires_at>clock_timestamp()",
            [found.id, this.hash(raw), current.membershipId, current.userId],
          )
        ).rows[0];
        if (
          !row ||
          !(
            await tx.query("SELECT api_token_issuer_factor_current($1) AS ok", [
              current.membershipId,
            ])
          ).rows[0].ok
        )
          throw new DomainError(401, "INVALID_API_TOKEN");
        if (!row.scopes.includes(requiredScope))
          throw new DomainError(403, "API_TOKEN_SCOPE_REQUIRED");
        return current;
      });
    } catch (error) {
      if (
        error instanceof DomainError &&
        ["NOT_FOUND", "MEMBERSHIP_CHANGED"].includes(error.code)
      )
        throw new DomainError(401, "INVALID_API_TOKEN");
      throw error;
    }
  }
}
