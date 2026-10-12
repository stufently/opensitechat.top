import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { DomainError } from "../../../contracts/src/common.js";
import {
  withTenant,
  type TenantTx,
} from "../../../db/src/tenant-transaction.js";
import { enqueueEvent } from "../../../adapters/src/queue/outbox.js";
import {
  addBusinessSeconds,
  businessSecondsBetween,
  DEFAULT_SCHEDULE,
  type BusinessSchedule,
} from "../notifications/schedule.js";

async function time(tx: TenantTx, now?: Date): Promise<string> {
  return (
    now ?? (await tx.query("SELECT clock_timestamp() AS now")).rows[0].now
  ).toISOString();
}
/** Conversation is already locked by the caller; no nested transaction or provider call. */
export async function openServiceCycle(
  tx: TenantTx,
  row: any,
  now?: Date,
  forceReopen = false,
): Promise<void> {
  if (
    !["open", "pending"].includes(row.status) ||
    row.handling_mode === "ai_active"
  )
    return;
  if (
    (
      await tx.query(
        "SELECT id FROM service_cycles WHERE conversation_id=$1 AND state='pending'",
        [row.id],
      )
    ).rows.length
  )
    return;
  if (!forceReopen) {
    const lastPublic = (
      await tx.query(
        "SELECT sender_kind FROM messages WHERE conversation_id=$1 AND visibility='public' ORDER BY seq DESC LIMIT 1",
        [row.id],
      )
    ).rows[0];
    if (lastPublic?.sender_kind !== "visitor") return;
  }
  const latest = (
    await tx.query(
      "SELECT version,timezone,weekly,exceptions FROM business_schedules WHERE site_id=$1 ORDER BY version DESC LIMIT 1",
      [row.site_id],
    )
  ).rows[0];
  const schedule: BusinessSchedule = latest
    ? {
        timezone: latest.timezone,
        weekly: latest.weekly,
        exceptions: latest.exceptions,
      }
    : DEFAULT_SCHEDULE;
  const opened = await time(tx, now);
  let due: string | null = null,
    escalation: string | null = null;
  try {
    if (
      schedule.weekly.length === 0 &&
      schedule.exceptions.every((x) => x.intervals.length === 0)
    )
      throw new DomainError(422, "NO_OPENING");
    due = addBusinessSeconds(opened, schedule, 120).toString();
    escalation = addBusinessSeconds(due, schedule, 120).toString();
  } catch (error) {
    if (!(error instanceof DomainError) || error.code !== "NO_OPENING")
      throw error;
  }
  const cycle = (
    await tx.query(
      `INSERT INTO service_cycles(workspace_id,site_id,conversation_id,cycle_no,opened_at,schedule_version,schedule_snapshot,due_at,escalation_due_at,scheduling_reason)
    SELECT $1,$2,$3,COALESCE(max(cycle_no),0)+1,$4,$5,$6,$7,$8,$9 FROM service_cycles WHERE conversation_id=$3 RETURNING id`,
      [
        tx.workspaceId,
        row.site_id,
        row.id,
        opened,
        latest?.version ?? null,
        JSON.stringify(schedule),
        due,
        escalation,
        due && escalation ? null : "NO_OPENING",
      ],
    )
  ).rows[0];
  if (due)
    await tx.query(
      "INSERT INTO scheduler_due(workspace_id,kind,ref_id,due_at)VALUES($1,'sla.breach',$2,$3)",
      [tx.workspaceId, cycle.id, due],
    );
}
export async function closeServiceCycle(
  tx: TenantTx,
  row: any,
  answered: boolean,
  now?: Date,
): Promise<void> {
  const cycle = (
    await tx.query(
      "SELECT * FROM service_cycles WHERE conversation_id=$1 AND state='pending' FOR UPDATE",
      [row.id],
    )
  ).rows[0];
  if (!cycle) return;
  const closed = await time(tx, now);
  const seconds = answered
    ? businessSecondsBetween(
        cycle.opened_at.toISOString(),
        closed,
        cycle.schedule_snapshot,
      )
    : null;
  await tx.query(
    "UPDATE service_cycles SET state=$2,closed_at=$3,answered_at=CASE WHEN $2='answered' THEN $3::timestamptz ELSE NULL END,business_seconds=$4 WHERE id=$1",
    [cycle.id, answered ? "answered" : "closed_without_reply", closed, seconds],
  );
  // A late reply remains a breach even if the scanner has not yet run.
  if (cycle.due_at && new Date(closed) >= cycle.due_at && !cycle.breached_at)
    await slaEvent(tx, row, cycle, "breach", cycle.due_at);
  await tx.query(
    "DELETE FROM scheduler_due WHERE ref_id=$1 AND kind IN('sla.breach','sla.escalation')",
    [cycle.id],
  );
}
async function slaEvent(
  tx: TenantTx,
  row: any,
  cycle: any,
  kind: "breach" | "escalation",
  occurred: Date,
) {
  const column = kind === "breach" ? "breached_at" : "escalated_at";
  const changed = await tx.query(
    `UPDATE service_cycles SET ${column}=$2 WHERE id=$1 AND ${column} IS NULL RETURNING id`,
    [cycle.id, occurred],
  );
  if (!changed.rows.length) return;
  // Read head again: another cycle event in this transaction may have advanced it.
  const head = (
    await tx.query("SELECT next_seq FROM conversations WHERE id=$1", [row.id])
  ).rows[0];
  const id = randomUUID(),
    type = kind === "breach" ? "sla.breached" : "sla.escalated";
  await tx.query(
    "INSERT INTO conversation_events(id,workspace_id,site_id,conversation_id,seq,public_seq,type,payload,created_at)VALUES($1,$2,$3,$4,$5,NULL,$6,$7,$8)",
    [
      id,
      tx.workspaceId,
      row.site_id,
      row.id,
      head.next_seq,
      type,
      JSON.stringify({
        cycle_id: cycle.id,
        cycle_no: cycle.cycle_no,
        due_at: cycle.due_at.toISOString(),
      }),
      occurred,
    ],
  );
  await tx.query("UPDATE conversations SET next_seq=next_seq+1 WHERE id=$1", [
    row.id,
  ]);
  await enqueueEvent(tx, {
    id,
    type,
    aggregate_id: row.id,
    payload: { conversation_id: row.id, event_id: id },
    dedupe_key: id,
  });
}
export class SLAService {
  constructor(private pool: Pool) {}
  async scanWorkspace(
    workspaceId: string,
    now?: Date,
    limit = 100,
  ): Promise<number> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new DomainError(422, "INVALID_LIMIT");
    return withTenant(this.pool, workspaceId, async (tx) => {
      const workspace = (
        await tx.query(
          "SELECT id FROM workspaces WHERE id=$1 AND lifecycle='active' FOR UPDATE",
          [workspaceId],
        )
      ).rows[0];
      if (!workspace) return 0;
      const instant = await time(tx, now);
      const ids = (
        await tx.query(
          `SELECT c.id,c.site_id,c.visitor_id,x.id AS cycle_id FROM service_cycles x JOIN conversations c ON c.id=x.conversation_id JOIN scheduler_due d ON d.ref_id=x.id AND d.kind IN('sla.breach','sla.escalation') WHERE x.state='pending' AND x.due_at<=$1 AND (x.breached_at IS NULL OR (x.escalation_due_at<=$1 AND x.escalated_at IS NULL)) ORDER BY x.due_at,x.id LIMIT $2`,
          [instant, limit],
        )
      ).rows;
      let count = 0;
      for (const ref of ids) {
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
            ref.id,
          ])
        ).rows[0];
        const cycle = (
          await tx.query(
            "SELECT * FROM service_cycles WHERE id=$1 AND state='pending' FOR UPDATE",
            [ref.cycle_id],
          )
        ).rows[0];
        if (
          !site ||
          !visitor ||
          !cycle ||
          !["open", "pending"].includes(row.status)
        ) {
          await tx.query(
            "DELETE FROM scheduler_due WHERE ref_id=$1 AND kind IN('sla.breach','sla.escalation')",
            [ref.cycle_id],
          );
          continue;
        }
        if (!cycle.breached_at) {
          await slaEvent(tx, row, cycle, "breach", cycle.due_at);
          await tx.query(
            "DELETE FROM scheduler_due WHERE ref_id=$1 AND kind='sla.breach'",
            [cycle.id],
          );
          if (cycle.escalation_due_at)
            await tx.query(
              "INSERT INTO scheduler_due(workspace_id,kind,ref_id,due_at)VALUES($1,'sla.escalation',$2,$3)ON CONFLICT DO NOTHING",
              [workspaceId, cycle.id, cycle.escalation_due_at],
            );
        }
        if (
          cycle.escalation_due_at &&
          cycle.escalation_due_at <= new Date(instant) &&
          !cycle.escalated_at
        ) {
          await slaEvent(tx, row, cycle, "escalation", cycle.escalation_due_at);
          await tx.query(
            "DELETE FROM scheduler_due WHERE ref_id=$1 AND kind='sla.escalation'",
            [cycle.id],
          );
        }
        count++;
      }
      return count;
    });
  }
}
