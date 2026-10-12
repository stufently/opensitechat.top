import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  DomainError,
  type Visitor,
} from "../../../../packages/contracts/src/common.js";
import { withTenant } from "../../../../packages/db/src/tenant-transaction.js";
import { assertVisitor } from "../../../../packages/domain/src/identity/visitor.js";

export class RealtimeCredentials {
  constructor(
    private auth: Pool,
    private tenant: Pool,
    private hashingKey: string,
  ) {}
  private hash(value: string) {
    return createHmac("sha256", this.hashingKey).update(value).digest("hex");
  }
  async assertCurrent(actor: Visitor) {
    return withTenant(this.tenant, actor.workspaceId, (tx) =>
      assertVisitor(tx, actor),
    );
  }
  async issue(actor: Visitor, origin: string) {
    const ticket = randomBytes(32).toString("base64url");
    const expiresAt = await withTenant(
      this.tenant,
      actor.workspaceId,
      async (tx) => {
        await assertVisitor(tx, actor, true);
        await this.auth.query(
          "DELETE FROM auth_ws_tickets WHERE ticket_hash IN(SELECT ticket_hash FROM auth_ws_tickets WHERE expires_at<=clock_timestamp() ORDER BY expires_at LIMIT 100)",
        );
        const inserted = await this.auth.query(
          "INSERT INTO auth_ws_tickets(ticket_hash,workspace_ref,site_ref,visitor_ref,session_ref,identity_version,origin)VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING expires_at",
          [
            this.hash(ticket),
            actor.workspaceId,
            actor.siteId,
            actor.visitorId,
            actor.sessionId,
            actor.identityVersion,
            origin,
          ],
        );
        return inserted.rows[0].expires_at as Date;
      },
    );
    return { ticket, expires_at: expiresAt.toISOString() };
  }
  async consume(ticket: string, origin: string): Promise<Visitor> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(ticket))
      throw new DomainError(401, "INVALID_WS_TICKET");
    const row = (
      await this.auth.query(
        "DELETE FROM auth_ws_tickets WHERE ticket_hash=$1 AND origin=$2 AND expires_at>clock_timestamp() RETURNING workspace_ref,site_ref,visitor_ref,session_ref,identity_version",
        [this.hash(ticket), origin],
      )
    ).rows[0];
    if (!row) throw new DomainError(401, "INVALID_WS_TICKET");
    const actor: Visitor = {
      kind: "visitor",
      workspaceId: row.workspace_ref,
      siteId: row.site_ref,
      visitorId: row.visitor_ref,
      sessionId: row.session_ref,
      identityVersion: row.identity_version,
    };
    await this.assertCurrent(actor);
    return actor;
  }
  async claim(scope: string) {
    await this.auth.query(
      "DELETE FROM auth_ws_leases WHERE expires_at<=clock_timestamp() AND connection_id IN(SELECT connection_id FROM auth_ws_leases WHERE expires_at<=clock_timestamp() ORDER BY expires_at LIMIT 100)",
    );
    const client = await this.auth.connect(),
      hash = this.hash(scope),
      id = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout='5s'");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('opensitechat.ws:'||$1,0))",
        [hash],
      );
      await client.query(
        "DELETE FROM auth_ws_leases WHERE scope_hash=$1 AND expires_at<=clock_timestamp()",
        [hash],
      );
      if (
        Number(
          (
            await client.query(
              "SELECT count(*) AS count FROM auth_ws_leases WHERE scope_hash=$1 AND expires_at>clock_timestamp()",
              [hash],
            )
          ).rows[0].count,
        ) >= 10
      )
        throw new DomainError(429, "WS_CONNECTION_LIMIT");
      await client.query(
        "INSERT INTO auth_ws_leases(scope_hash,connection_id)VALUES($1,$2)",
        [hash, id],
      );
      await client.query("COMMIT");
      return id;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async renew(id: string) {
    // Read without a row lock: claim always takes the scope advisory lock first.
    const row = (
      await this.auth.query(
        "SELECT scope_hash FROM auth_ws_leases WHERE connection_id=$1",
        [id],
      )
    ).rows[0];
    if (!row) return false;
    const client = await this.auth.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout='5s'");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('opensitechat.ws:'||$1,0))",
        [row.scope_hash],
      );
      const renewed = await client.query(
        "UPDATE auth_ws_leases SET expires_at=clock_timestamp()+interval'60 seconds' WHERE connection_id=$1 AND scope_hash=$2 AND expires_at>clock_timestamp() RETURNING connection_id",
        [id, row.scope_hash],
      );
      await client.query("COMMIT");
      return renewed.rows.length === 1;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async release(id: string) {
    await this.auth.query("DELETE FROM auth_ws_leases WHERE connection_id=$1", [
      id,
    ]);
  }
}
