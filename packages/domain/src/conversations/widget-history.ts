import type { Pool } from "pg";
import { DomainError, type Visitor } from "../../../contracts/src/common.js";
import { withTenant } from "../../../db/src/tenant-transaction.js";
import { assertVisitor } from "../identity/visitor.js";

export class WidgetHistoryService {
  constructor(private pool: Pool) {}

  async recent(actor: Visitor) {
    if (actor.kind !== "visitor") throw new DomainError(403, "FORBIDDEN");
    return withTenant(this.pool, actor.workspaceId, async (tx) => {
      await assertVisitor(tx, actor);
      return (
        (
          await tx.query(
            `SELECT id,site_id,version,status,handling_mode,resolution_no,
            created_at,updated_at,last_public_seq,resolved_at
           FROM conversations WHERE visitor_id=$1 AND site_id=$2
             AND status IN ('open','pending','resolved')
           ORDER BY (status IN ('open','pending')) DESC,created_at DESC,id DESC
           LIMIT 1`,
            [actor.visitorId, actor.siteId],
          )
        ).rows[0] ?? null
      );
    });
  }
}
