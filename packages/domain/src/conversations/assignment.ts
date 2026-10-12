import type { Pool } from "pg";
import { DomainError } from "../../../contracts/src/common.js";
import {
  withTenant,
  type TenantTx,
} from "../../../db/src/tenant-transaction.js";
import { cancelQueuedAutopilot, lifecycleEvent } from "../ai/autopilot.js";
import { openServiceCycle } from "../reporting/sla.js";
export type AssignmentResult = {
  assigned: boolean;
  assignee_id: string | null;
};
export async function scheduleAssignment(
  tx: TenantTx,
  row: any,
): Promise<void> {
  if (
    row.handling_mode === "human_queue" &&
    ["open", "pending"].includes(row.status)
  )
    await tx.query(
      "INSERT INTO scheduler_due(workspace_id,kind,ref_id,due_at)VALUES($1,'service.assignment',$2,now())ON CONFLICT(workspace_id,kind,ref_id) DO NOTHING",
      [tx.workspaceId, row.id],
    );
  else
    await tx.query(
      "DELETE FROM scheduler_due WHERE kind='service.assignment' AND ref_id=$1",
      [row.id],
    );
}
export class AssignmentService {
  constructor(private pool: Pool) {}
  async assignNext(
    workspaceId: string,
    conversationId: string,
  ): Promise<AssignmentResult> {
    return withTenant(this.pool, workspaceId, async (tx) => {
      if (
        !(
          await tx.query(
            "SELECT id FROM workspaces WHERE id=$1 AND lifecycle='active' FOR UPDATE",
            [workspaceId],
          )
        ).rows.length
      )
        return { assigned: false, assignee_id: null };
      const ref = (
        await tx.query(
          "SELECT site_id,visitor_id FROM conversations WHERE id=$1",
          [conversationId],
        )
      ).rows[0];
      if (!ref) {
        await tx.query(
          "DELETE FROM scheduler_due WHERE kind='service.assignment' AND ref_id=$1",
          [conversationId],
        );
        return { assigned: false, assignee_id: null };
      }
      const site = (
        await tx.query(
          "SELECT id FROM sites WHERE id=$1 AND state='active' FOR UPDATE",
          [ref.site_id],
        )
      ).rows[0];
      const visitor = (
        await tx.query(
          "SELECT id FROM visitors WHERE id=$1 AND deleted_at IS NULL AND blocked_at IS NULL FOR UPDATE",
          [ref.visitor_id],
        )
      ).rows[0];
      const row = (
        await tx.query("SELECT * FROM conversations WHERE id=$1 FOR UPDATE", [
          conversationId,
        ])
      ).rows[0];
      if (
        !site ||
        !visitor ||
        !["open", "pending"].includes(row.status) ||
        row.handling_mode !== "human_queue" ||
        row.assignee_id
      ) {
        await tx.query(
          "DELETE FROM scheduler_due WHERE kind='service.assignment' AND ref_id=$1",
          [conversationId],
        );
        return {
          assigned: false,
          assignee_id: site && visitor ? row.assignee_id : null,
        };
      }
      const candidate = (
        await tx.query(`SELECT m.* FROM memberships m
        WHERE m.state='active' AND m.available AND m.last_seen_at>clock_timestamp()-interval'60 seconds'
        AND (SELECT count(*) FROM conversations c WHERE c.assignee_id=m.id AND c.status IN('open','pending'))<m.capacity
        ORDER BY (SELECT count(*) FROM conversations c WHERE c.assignee_id=m.id AND c.status IN('open','pending')),m.last_assigned_at NULLS FIRST,m.id
        LIMIT 1 FOR UPDATE OF m`)
      ).rows[0];
      if (!candidate) {
        await tx.query(
          "INSERT INTO scheduler_due(workspace_id,kind,ref_id,due_at)VALUES($1,'service.assignment',$2,clock_timestamp()+interval'25 seconds')ON CONFLICT(workspace_id,kind,ref_id)DO UPDATE SET due_at=EXCLUDED.due_at",
          [workspaceId, conversationId],
        );
        return { assigned: false, assignee_id: null };
      }
      const updated = (
        await tx.query(
          "UPDATE conversations SET assignee_id=$2,handling_mode='human_active',version=version+1,handling_version=handling_version+1 WHERE id=$1 RETURNING *",
          [conversationId, candidate.id],
        )
      ).rows[0];
      await tx.query(
        "UPDATE memberships SET last_assigned_at=clock_timestamp() WHERE id=$1",
        [candidate.id],
      );
      await cancelQueuedAutopilot(tx, conversationId);
      await openServiceCycle(tx, updated);
      await lifecycleEvent(tx, updated, "conversation.assigned", {
        assigned: true,
        assignee_membership_id: candidate.id,
      });
      await scheduleAssignment(tx, updated);
      return { assigned: true, assignee_id: candidate.id };
    });
  }
  async scanWorkspace(workspaceId: string, limit = 100): Promise<number> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new DomainError(422, "INVALID_LIMIT");
    const ids = await withTenant(
      this.pool,
      workspaceId,
      async (tx) =>
        (
          await tx.query(
            "SELECT ref_id AS id FROM scheduler_due WHERE kind='service.assignment' AND due_at<=clock_timestamp() ORDER BY due_at,ref_id LIMIT $1",
            [limit],
          )
        ).rows,
    );
    let count = 0;
    for (const row of ids)
      if ((await this.assignNext(workspaceId, row.id)).assigned) count++;
    return count;
  }
}
