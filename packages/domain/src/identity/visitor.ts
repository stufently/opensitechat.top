import { createHmac, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import type { AppConfig } from "../../../contracts/src/config.js";
import { DomainError, type Visitor } from "../../../contracts/src/common.js";
import {
  withTenant,
  type TenantTx,
} from "../../../db/src/tenant-transaction.js";
export class VisitorService {
  constructor(
    private pool: Pool,
    private auth: Pool,
    private config: AppConfig,
  ) {}
  hash(token: string) {
    return createHmac("sha256", this.config.hashingKey)
      .update(token)
      .digest("hex");
  }
  async lookupSite(key: string, origin: string) {
    const row = (
      await this.auth.query(
        "SELECT * FROM auth_site_lookup WHERE public_key=$1 AND origin=$2 AND state='active'",
        [key, origin],
      )
    ).rows[0];
    if (!row || (this.config.mode === "saas" && !row.verified_at))
      throw new DomainError(404, "SITE_UNAVAILABLE");
    return row;
  }
  async createSession(key: string, origin: string, locale = "en") {
    const site = await this.lookupSite(key, origin);
    const token = randomBytes(32).toString("base64url");
    return withTenant(this.pool, site.workspace_id, async (tx) => {
      const visitor = (
        await tx.query(
          "INSERT INTO visitors(workspace_id,site_id)VALUES($1,$2)RETURNING id",
          [site.workspace_id, site.id],
        )
      ).rows[0];
      const session = (
        await tx.query(
          "INSERT INTO visitor_sessions(workspace_id,site_id,visitor_id,token_hash)VALUES($1,$2,$3,$4)RETURNING expires_at",
          [site.workspace_id, site.id, visitor.id, this.hash(token)],
        )
      ).rows[0];
      await tx.query(
        "INSERT INTO contacts(workspace_id,site_id,visitor_id)VALUES($1,$2,$3)",
        [site.workspace_id, site.id, visitor.id],
      );
      return { token, expires_at: session.expires_at, locale };
    });
  }
  async authenticate(token: string): Promise<Visitor> {
    if (!token || token.length > 128)
      throw new DomainError(401, "INVALID_SESSION");
    const row = (
      await this.auth.query(
        "SELECT * FROM auth_visitor_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now()",
        [this.hash(token)],
      )
    ).rows[0];
    if (!row) throw new DomainError(401, "INVALID_SESSION");
    return {
      kind: "visitor",
      workspaceId: row.workspace_id,
      siteId: row.site_id,
      visitorId: row.visitor_id,
      sessionId: row.id,
      identityVersion: row.identity_version,
    };
  }
}
export async function assertVisitor(
  tx: TenantTx,
  actor: Visitor,
  lock = false,
) {
  const row = (
    await tx.query(
      `SELECT * FROM visitors WHERE id=$1 AND site_id=$2 AND deleted_at IS NULL ${lock ? "FOR UPDATE" : ""}`,
      [actor.visitorId, actor.siteId],
    )
  ).rows[0];
  if (!row || row.identity_version !== actor.identityVersion)
    throw new DomainError(404, "NOT_FOUND");
  if (row.blocked_at) throw new DomainError(403, "VISITOR_BLOCKED");
  const session = (
    await tx.query(
      "SELECT id FROM visitor_sessions WHERE id=$1 AND visitor_id=$2 AND revoked_at IS NULL AND expires_at>now()AND identity_version=$3",
      [actor.sessionId, actor.visitorId, actor.identityVersion],
    )
  ).rows[0];
  if (!session) throw new DomainError(401, "INVALID_SESSION");
  await tx.query(
    "UPDATE visitor_sessions SET last_seen_at=now(),expires_at=now()+interval'30 days'WHERE id=$1 AND last_seen_at<now()-interval'5 minutes'",
    [actor.sessionId],
  );
  return row;
}
