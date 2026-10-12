import type { Pool } from "pg";
import { DomainError, type Visitor } from "../../../contracts/src/common.js";
import {
  withTenant,
  type TenantTx,
} from "../../../db/src/tenant-transaction.js";
import { assertVisitor } from "../identity/visitor.js";
import { cancelQueuedAutopilot, lifecycleEvent } from "../ai/autopilot.js";
import { closeServiceCycle } from "./sla.js";
export type CSAT = { resolution_no: number; rating: "good" | "bad" };
export type CSATState = {
  status: "open" | "pending" | "resolved" | "spam";
  version: number;
  resolution_no: number;
  rating: "good" | "bad" | null;
  can_confirm_ai_resolution: boolean;
};
async function eligible(tx: TenantTx, row: any): Promise<boolean> {
  if (
    row.status !== "open" ||
    row.handling_mode !== "ai_active" ||
    row.assignee_id ||
    !row.last_ai_answered_trigger_seq
  )
    return false;
  const check = (
    await tx.query(
      `SELECT EXISTS(SELECT 1 FROM messages m JOIN ai_runs r ON r.id=m.ai_run_id
    WHERE m.conversation_id=$1 AND m.sender_kind='ai' AND m.visibility='public' AND r.execution_kind='autopilot' AND r.state='succeeded'
    AND r.handling_version=$2 AND r.trigger_seq=$3 AND m.seq>(SELECT COALESCE(max(seq),0) FROM messages WHERE conversation_id=$1 AND sender_kind='visitor' AND visibility='public')
    AND r.trigger_seq=(SELECT max(seq) FROM messages WHERE conversation_id=$1 AND sender_kind='visitor' AND visibility='public')
    AND NOT EXISTS(SELECT 1 FROM messages later WHERE later.conversation_id=$1 AND later.visibility='public' AND later.seq>m.seq)) AS eligible`,
      [row.id, row.handling_version, row.last_ai_answered_trigger_seq],
    )
  ).rows[0];
  return check.eligible;
}
export class CSATService {
  constructor(private pool: Pool) {}
  private async transaction<T>(
    actor: Visitor,
    id: string,
    fn: (tx: TenantTx, row: any) => Promise<T>,
  ): Promise<T> {
    if (actor.kind !== "visitor") throw new DomainError(403, "FORBIDDEN");
    return withTenant(this.pool, actor.workspaceId, async (tx) => {
      await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        actor.workspaceId,
      ]);
      await tx.query("SELECT id FROM sites WHERE id=$1 FOR UPDATE", [
        actor.siteId,
      ]);
      await assertVisitor(tx, actor, true);
      const row = (
        await tx.query(
          "SELECT * FROM conversations WHERE id=$1 AND site_id=$2 AND visitor_id=$3 FOR UPDATE",
          [id, actor.siteId, actor.visitorId],
        )
      ).rows[0];
      if (!row) throw new DomainError(404, "NOT_FOUND");
      return fn(tx, row);
    });
  }
  get(actor: Visitor, id: string): Promise<CSATState> {
    return this.transaction(actor, id, async (tx, row) => {
      const rating = (
        await tx.query(
          "SELECT rating FROM csat_ratings WHERE conversation_id=$1 AND resolution_no=$2",
          [id, row.resolution_no],
        )
      ).rows[0];
      return {
        status: row.status,
        version: row.version,
        resolution_no: row.resolution_no,
        rating: rating?.rating ?? null,
        can_confirm_ai_resolution: await eligible(tx, row),
      };
    });
  }
  submit(actor: Visitor, id: string, input: CSAT): Promise<CSAT> {
    if (
      !Number.isSafeInteger(input.resolution_no) ||
      input.resolution_no < 1 ||
      !["good", "bad"].includes(input.rating)
    )
      throw new DomainError(422, "INVALID_CSAT");
    return this.transaction(actor, id, async (tx, row) => {
      if (
        row.status !== "resolved" ||
        row.resolution_no !== input.resolution_no
      )
        throw new DomainError(409, "RESOLUTION_CONFLICT");
      const prior = (
        await tx.query(
          "SELECT rating FROM csat_ratings WHERE conversation_id=$1 AND resolution_no=$2",
          [id, input.resolution_no],
        )
      ).rows[0];
      if (prior && prior.rating !== input.rating)
        throw new DomainError(409, "CSAT_CONFLICT");
      if (!prior)
        await tx.query(
          "INSERT INTO csat_ratings(workspace_id,site_id,conversation_id,resolution_no,rating)VALUES($1,$2,$3,$4,$5)",
          [
            actor.workspaceId,
            actor.siteId,
            id,
            input.resolution_no,
            input.rating,
          ],
        );
      return { resolution_no: input.resolution_no, rating: input.rating };
    });
  }
  confirmAIResolution(
    actor: Visitor,
    id: string,
    expected_version: number,
  ): Promise<{ resolution_no: number; version: number; status: "resolved" }> {
    return this.transaction(actor, id, async (tx, row) => {
      if (row.version !== expected_version)
        throw new DomainError(409, "VERSION_CONFLICT", {
          current_version: row.version,
        });
      if (!(await eligible(tx, row)))
        throw new DomainError(409, "AI_RESOLUTION_UNAVAILABLE");
      const updated = (
        await tx.query(
          "UPDATE conversations SET status='resolved',resolved_at=now(),resolution_no=resolution_no+1,version=version+1,handling_version=handling_version+1 WHERE id=$1 RETURNING *",
          [id],
        )
      ).rows[0];
      await tx.query(
        "INSERT INTO ai_confirmed_resolutions(workspace_id,site_id,conversation_id,resolution_no,trigger_seq)VALUES($1,$2,$3,$4,$5)",
        [
          actor.workspaceId,
          actor.siteId,
          id,
          updated.resolution_no,
          row.last_ai_answered_trigger_seq,
        ],
      );
      await cancelQueuedAutopilot(tx, id);
      await lifecycleEvent(tx, updated, "conversation.status_changed", {
        status: "resolved",
        resolution_no: updated.resolution_no,
      });
      await closeServiceCycle(tx, updated, false);
      return {
        resolution_no: updated.resolution_no,
        version: updated.version,
        status: "resolved",
      };
    });
  }
}
