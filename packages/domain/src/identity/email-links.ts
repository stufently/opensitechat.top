import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import type { AppConfig } from "../../../contracts/src/config.js";
import { DomainError, type Visitor } from "../../../contracts/src/common.js";
import { withTenant } from "../../../db/src/tenant-transaction.js";
import {
  assertVisitor,
  VisitorService,
  type VisitorSession,
} from "./visitor.js";
import { normalizeEmail } from "./contacts.js";
export type ContinuationSession = VisitorSession & {
  public_key: string;
  parent_origin: string;
};
export type EmailPurpose = "continuation" | "verification";
export interface VisitorMailAdapter {
  send(message: {
    to: string;
    url: string;
    purpose: EmailPurpose;
  }): Promise<void>;
}
export class EmailLinksService {
  private visitors: VisitorService;
  constructor(
    private pool: Pool,
    private auth: Pool,
    private config: AppConfig,
    private mail?: VisitorMailAdapter,
  ) {
    this.visitors = new VisitorService(pool, auth, config);
  }
  async requestEmailLink(
    actor: Visitor,
    email: string,
    purpose: EmailPurpose = "continuation",
  ): Promise<void> {
    email = normalizeEmail(email);
    if (!["continuation", "verification"].includes(purpose))
      throw new DomainError(422, "INVALID_EMAIL_PURPOSE");
    if (!this.mail) throw new DomainError(503, "EMAIL_UNAVAILABLE");
    const delivery = await withTenant(
      this.pool,
      actor.workspaceId,
      async (tx) => {
        await assertVisitor(tx, actor, true);
        const count = (
          await tx.query(
            "SELECT count(*) FROM visitor_email_links WHERE session_id=$1 AND created_at>now()-interval'1 hour'",
            [actor.sessionId],
          )
        ).rows[0].count;
        // A suppressed request receives exactly the same HTTP response as a sent request.
        if (Number(count) >= 3) return null;
        await tx.query(
          "UPDATE contacts SET email=$2,email_verified_at=CASE WHEN email=$2 THEN email_verified_at ELSE NULL END,updated_at=now()WHERE visitor_id=$1 AND site_id=$3",
          [actor.visitorId, email, actor.siteId],
        );
        const token = randomBytes(32).toString("base64url");
        const row = (
          await tx.query(
            "INSERT INTO visitor_email_links(workspace_id,site_id,visitor_id,session_id,identity_version,email,purpose,token_hash)VALUES($1,$2,$3,$4,$5,$6,$7,$8)RETURNING id",
            [
              actor.workspaceId,
              actor.siteId,
              actor.visitorId,
              actor.sessionId,
              actor.identityVersion,
              email,
              purpose,
              this.visitors.hash(`email-link:${token}`),
            ],
          )
        ).rows[0];
        const url = new URL(
          purpose === "verification" ? "/widget/email/verify" : "/widget/email",
          this.config.widgetUrl,
        );
        url.hash = token;
        return { id: row.id, to: email, url: url.href, purpose };
      },
    );
    if (delivery) {
      try {
        await this.mail.send({
          to: delivery.to,
          url: delivery.url,
          purpose: delivery.purpose,
        });
      } catch {
        await withTenant(this.pool, actor.workspaceId, (tx) =>
          tx.query(
            "UPDATE visitor_email_links SET revoked_at=now()WHERE id=$1",
            [delivery.id],
          ),
        );
        throw new DomainError(503, "EMAIL_UNAVAILABLE");
      }
    }
  }
  private async consume(
    token: string,
    purpose: EmailPurpose,
  ): Promise<ContinuationSession | { verified: true }> {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token))
      throw new DomainError(409, "EMAIL_LINK_INVALID");
    const hash = this.visitors.hash(`email-link:${token}`);
    const found = (
      await this.auth.query(
        "SELECT * FROM auth_visitor_email_links WHERE token_hash=$1 AND purpose=$2 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>now()",
        [hash, purpose],
      )
    ).rows[0];
    if (!found) throw new DomainError(409, "EMAIL_LINK_INVALID");
    return withTenant(this.pool, found.workspace_id, async (tx) => {
      // Lock the visitor before the token, matching reset/contact/delete lock order.
      const actor: Visitor = {
        kind: "visitor",
        workspaceId: found.workspace_id,
        siteId: found.site_id,
        visitorId: found.visitor_id,
        sessionId: found.session_id,
        identityVersion: found.identity_version,
      };
      await assertVisitor(tx, actor, true);
      const row = (
        await tx.query(
          "SELECT l.* FROM visitor_email_links l JOIN contacts c ON c.visitor_id=l.visitor_id AND c.site_id=l.site_id AND c.workspace_id=l.workspace_id WHERE l.token_hash=$1 AND l.purpose=$2 AND l.expires_at>now()AND l.consumed_at IS NULL AND l.revoked_at IS NULL AND c.email=l.email FOR UPDATE OF l",
          [hash, purpose],
        )
      ).rows[0];
      if (!row) throw new DomainError(409, "EMAIL_LINK_INVALID");
      await tx.query(
        "UPDATE visitor_email_links SET consumed_at=now()WHERE id=$1",
        [row.id],
      );
      if (purpose === "verification") {
        await tx.query(
          "UPDATE contacts SET email_verified_at=now(),updated_at=now()WHERE visitor_id=$1 AND site_id=$2 AND email=$3",
          [actor.visitorId, actor.siteId, row.email],
        );
        return { verified: true };
      }
      const site = (
        await tx.query(
          "SELECT public_key FROM sites WHERE id=$1 AND state='active'",
          [actor.siteId],
        )
      ).rows[0];
      if (!site) throw new DomainError(409, "EMAIL_LINK_INVALID");
      return {
        ...(await this.visitors.issueSession(
          tx,
          actor.siteId,
          actor.visitorId,
          actor.identityVersion,
          true,
        )),
        public_key: site.public_key,
        parent_origin: new URL(this.config.widgetUrl).origin,
      };
    });
  }
  async exchangeEmailLink(token: string): Promise<ContinuationSession> {
    return (await this.consume(token, "continuation")) as ContinuationSession;
  }
  async verifyEmailLink(token: string): Promise<{ verified: true }> {
    return (await this.consume(token, "verification")) as { verified: true };
  }
}
