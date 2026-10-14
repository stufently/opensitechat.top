import { AbuseAdmission } from "../sites/abuse.js";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { AppConfig } from "../../../contracts/src/config.js";
import {
  DomainError,
  requireRole,
  type Member,
  type Visitor,
} from "../../../contracts/src/common.js";
import {
  withTenant,
  type TenantTx,
} from "../../../db/src/tenant-transaction.js";
import { memberTx, audit } from "../workspaces/service.js";
import {
  validateAssertion,
  sealIdentitySecret,
  openIdentitySecret,
  type IdentityAssertion,
} from "./assertions.js";
export type VisitorSession = { token: string; expires_at: Date };
export type IdentityResult = VisitorSession & {
  history_policy: "attached" | "current" | "separate";
};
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
  async createSession(
    key: string,
    origin: string,
    locale = "en",
    clientIp?: string,
  ) {
    const site = await this.lookupSite(key, origin);
    const token = randomBytes(32).toString("base64url");
    return withTenant(this.pool, site.workspace_id, async (tx) => {
      // Workspace SHARE, then site SHARE, then origin SHARE, then the visitor insert.
      // SHARE freezes non-key columns (lifecycle, state, verified_at); KEY SHARE does not.
      // Site SHARE already covers the visitors FK KEY SHARE, so the insert does not promote.
      const workspace = (
        await tx.query(
          `SELECT id FROM workspaces WHERE id=$1 AND lifecycle='active' FOR ${clientIp ? "UPDATE" : "SHARE"}`,
          [tx.workspaceId],
        )
      ).rows[0];
      if (!workspace) throw new DomainError(404, "SITE_UNAVAILABLE");
      const freshSite = (
        await tx.query(
          "SELECT id FROM sites WHERE id=$2 AND workspace_id=$1 AND public_key=$3 AND state='active' FOR SHARE",
          [tx.workspaceId, site.id, key],
        )
      ).rows[0];
      if (!freshSite) throw new DomainError(404, "SITE_UNAVAILABLE");
      const freshOrigin = (
        await tx.query(
          "SELECT site_id FROM site_origins WHERE workspace_id=$1 AND site_id=$2 AND origin=$3 AND ($4::boolean=false OR verified_at IS NOT NULL) FOR SHARE",
          [tx.workspaceId, site.id, origin, this.config.mode === "saas"],
        )
      ).rows[0];
      if (!freshOrigin) throw new DomainError(404, "SITE_UNAVAILABLE");
      if (
        !(
          await tx.query(
            "SELECT public.visitor_site_admitted($1,$2) AS admitted",
            [site.id, origin],
          )
        ).rows[0]?.admitted
      )
        throw new DomainError(404, "SITE_UNAVAILABLE");
      if (clientIp) {
        const decision = await new AbuseAdmission(
          this.pool,
          this.config.hashingKey,
        ).checkInTransaction(tx, {
          workspaceId: tx.workspaceId,
          siteId: site.id,
          attemptId: randomUUID(),
          action: "session",
          clientIp,
          origin,
        });
        if (!decision.allowed)
          throw new DomainError(429, "RATE_LIMITED", decision);
      }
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
  async issueSession(
    tx: TenantTx,
    siteId: string,
    visitorId: string,
    identityVersion: number,
    shortLived = false,
  ): Promise<VisitorSession> {
    const token = randomBytes(32).toString("base64url");
    const row = (
      await tx.query(
        "INSERT INTO visitor_sessions(workspace_id,site_id,visitor_id,token_hash,identity_version,expires_at,hard_expires_at)VALUES($1,$2,$3,$4,$5,now()+CASE WHEN $6 THEN interval'1 hour' ELSE interval'30 days' END,CASE WHEN $6 THEN now()+interval'1 hour' ELSE NULL END)RETURNING expires_at",
        [
          tx.workspaceId,
          siteId,
          visitorId,
          this.hash(token),
          identityVersion,
          shortLived,
        ],
      )
    ).rows[0];
    return { token, expires_at: row.expires_at };
  }
  async rotateIdentityKey(actor: Member, siteId: string) {
    return memberTx(this.pool, actor, async (tx, current) => {
      requireRole(current, "admin");
      const site = (
        await tx.query(
          "SELECT id FROM sites WHERE id=$1 AND state='active' FOR UPDATE",
          [siteId],
        )
      ).rows[0];
      if (!site) throw new DomainError(404, "NOT_FOUND");
      const secret = randomBytes(32).toString("base64url");
      const row = (
        await tx.query(
          "INSERT INTO site_identity_keys(workspace_id,site_id,encrypted_secret)VALUES($1,$2,$3)ON CONFLICT(workspace_id,site_id)DO UPDATE SET encrypted_secret=EXCLUDED.encrypted_secret,version=site_identity_keys.version+1,updated_at=now()RETURNING version",
          [
            current.workspaceId,
            siteId,
            sealIdentitySecret(
              secret,
              this.config.masterKey,
              `${current.workspaceId}:${siteId}`,
            ),
          ],
        )
      ).rows[0];
      await audit(tx, current, "identity.key_rotated", siteId);
      return { secret, version: row.version };
    });
  }
  async identifyVisitor(
    actor: Visitor,
    assertion: IdentityAssertion,
  ): Promise<IdentityResult> {
    return withTenant(this.pool, actor.workspaceId, async (tx) => {
      await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR SHARE", [
        actor.workspaceId,
      ]);
      // Site serialization prevents races assigning the same external ID to two visitors.
      const site = (
        await tx.query(
          "SELECT s.public_key,k.encrypted_secret FROM sites s LEFT JOIN site_identity_keys k ON k.workspace_id=s.workspace_id AND k.site_id=s.id WHERE s.id=$1 AND s.state='active' FOR NO KEY UPDATE OF s",
          [actor.siteId],
        )
      ).rows[0];
      if (!site?.encrypted_secret)
        throw new DomainError(401, "INVALID_ASSERTION");
      const current = await assertVisitor(tx, actor, true);
      validateAssertion(
        assertion,
        site.public_key,
        openIdentitySecret(
          site.encrypted_secret,
          this.config.masterKey,
          `${actor.workspaceId}:${actor.siteId}`,
        ),
      );
      await tx.query(
        "DELETE FROM identity_nonces WHERE site_id=$1 AND expires_at<now()",
        [actor.siteId],
      );
      const nonce = await tx.query(
        "INSERT INTO identity_nonces(workspace_id,site_id,nonce_hash,expires_at)VALUES($1,$2,$3,GREATEST(to_timestamp($4)+interval'31 seconds',now()+interval'1 minute'))ON CONFLICT DO NOTHING",
        [
          actor.workspaceId,
          actor.siteId,
          this.hash(`identity-nonce:${assertion.nonce}`),
          assertion.exp,
        ],
      );
      if (!nonce.rowCount) throw new DomainError(409, "ASSERTION_REPLAYED");
      let target = (
        await tx.query(
          "SELECT * FROM visitors WHERE site_id=$1 AND external_user_id=$2 FOR UPDATE",
          [actor.siteId, assertion.external_user_id],
        )
      ).rows[0];
      let history_policy: IdentityResult["history_policy"];
      if (target) {
        if (target.deleted_at || target.blocked_at)
          throw new DomainError(404, "NOT_FOUND");
        history_policy = target.id === current.id ? "current" : "separate";
      } else if (current.external_user_id === null) {
        target = (
          await tx.query(
            "UPDATE visitors SET external_user_id=$2,identity_version=identity_version+1,updated_at=now()WHERE id=$1 RETURNING *",
            [current.id, assertion.external_user_id],
          )
        ).rows[0];
        // Attaching changes the identity fence; invalidate all anonymous sessions and links.
        await tx.query(
          "UPDATE visitor_sessions SET revoked_at=now()WHERE visitor_id=$1 AND revoked_at IS NULL",
          [current.id],
        );
        await tx.query(
          "UPDATE visitor_email_links SET revoked_at=now()WHERE visitor_id=$1 AND revoked_at IS NULL",
          [current.id],
        );
        history_policy = "attached";
      } else {
        target = (
          await tx.query(
            "INSERT INTO visitors(workspace_id,site_id,external_user_id)VALUES($1,$2,$3)RETURNING *",
            [actor.workspaceId, actor.siteId, assertion.external_user_id],
          )
        ).rows[0];
        await tx.query(
          "INSERT INTO contacts(workspace_id,site_id,visitor_id)VALUES($1,$2,$3)",
          [actor.workspaceId, actor.siteId, target.id],
        );
        history_policy = "separate";
      }
      await tx.query(
        "UPDATE visitor_sessions SET revoked_at=now()WHERE id=$1",
        [actor.sessionId],
      );
      await tx.query(
        "UPDATE visitor_email_links SET revoked_at=now()WHERE session_id=$1 AND revoked_at IS NULL",
        [actor.sessionId],
      );
      await tx.query(
        "INSERT INTO audit_events(workspace_id,actor_ref,action,resource_id,safe_metadata)VALUES($1,$2,'visitor.identified',$3,$4)",
        [
          actor.workspaceId,
          JSON.stringify({
            visitor_id: actor.visitorId,
            session_id: actor.sessionId,
          }),
          target.id,
          JSON.stringify({ history_policy }),
        ],
      );
      return {
        ...(await this.issueSession(
          tx,
          actor.siteId,
          target.id,
          target.identity_version,
        )),
        history_policy,
      };
    });
  }
  async resetVisitor(actor: Visitor): Promise<VisitorSession> {
    return withTenant(this.pool, actor.workspaceId, async (tx) => {
      await assertVisitor(tx, actor, true);
      await tx.query(
        "UPDATE visitor_sessions SET revoked_at=now()WHERE id=$1",
        [actor.sessionId],
      );
      await tx.query(
        "UPDATE visitor_email_links SET revoked_at=now()WHERE session_id=$1 AND revoked_at IS NULL",
        [actor.sessionId],
      );
      const target = (
        await tx.query(
          "INSERT INTO visitors(workspace_id,site_id)VALUES($1,$2)RETURNING id,identity_version",
          [actor.workspaceId, actor.siteId],
        )
      ).rows[0];
      await tx.query(
        "INSERT INTO contacts(workspace_id,site_id,visitor_id)VALUES($1,$2,$3)",
        [actor.workspaceId, actor.siteId, target.id],
      );
      return this.issueSession(
        tx,
        actor.siteId,
        target.id,
        target.identity_version,
      );
    });
  }
  async authenticate(token: string): Promise<Visitor> {
    if (!token || token.length > 128)
      throw new DomainError(401, "INVALID_SESSION");
    const row = (
      await this.auth.query({
        name: "osc.visitor.authenticate.v1",
        text: "SELECT * FROM auth_visitor_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now()",
        values: [this.hash(token)],
      })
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
  if (lock) {
    // workspace SHARE -> site NO KEY UPDATE -> visitor FOR UPDATE.
    // FK insert takes KEY SHARE on sites; conversation commands already hold
    // workspace then site FOR UPDATE before this visitor row.
    await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR SHARE", [
      tx.workspaceId,
    ]);
    await tx.query(
      "SELECT id FROM sites WHERE id=$1 AND workspace_id=$2 FOR NO KEY UPDATE",
      [actor.siteId, tx.workspaceId],
    );
  }
  const row = (
    await tx.query({
      name: lock ? "osc.visitor.current.locked.v1" : "osc.visitor.current.v1",
      text: `SELECT v.* FROM visitors v JOIN sites s ON s.id=v.site_id AND s.workspace_id=v.workspace_id JOIN workspaces w ON w.id=v.workspace_id WHERE v.id=$1 AND v.site_id=$2 AND v.deleted_at IS NULL AND s.state='active' AND w.lifecycle='active' ${lock ? "FOR UPDATE OF v" : ""}`,
      values: [actor.visitorId, actor.siteId],
    })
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
  if (
    !(
      await tx.query(
        "SELECT public.visitor_site_admitted($1,NULL) AS admitted",
        [actor.siteId],
      )
    ).rows[0]?.admitted
  )
    throw new DomainError(401, "INVALID_SESSION");
  await tx.query(
    "UPDATE visitor_sessions SET last_seen_at=now(),expires_at=LEAST(now()+interval'30 days',hard_expires_at)WHERE id=$1 AND last_seen_at<now()-interval'5 minutes'",
    [actor.sessionId],
  );
  return row;
}
