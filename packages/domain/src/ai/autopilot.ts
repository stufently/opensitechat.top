import { openServiceCycle } from "../reporting/sla.js";
import { scheduleAssignment } from "../conversations/assignment.js";
import { randomUUID } from "node:crypto";
import { runtimeConfig } from "./activation.js";
import type { TenantTx } from "../../../db/src/tenant-transaction.js";
import { enqueueEvent } from "../../../adapters/src/queue/outbox.js";
export async function cancelQueuedAutopilot(
  tx: TenantTx,
  conversationId: string,
) {
  const rows = (
    await tx.query(
      "UPDATE ai_runs SET state='suppressed',finished_at=now(),error_code='TAKEOVER' WHERE conversation_id=$1 AND execution_kind='autopilot' AND state='queued' AND NOT EXISTS(SELECT 1 FROM ai_call_ledger l WHERE l.run_id=ai_runs.id) RETURNING id",
      [conversationId],
    )
  ).rows;
  for (const row of rows)
    await tx.query(
      "DELETE FROM scheduler_due WHERE ref_id=$1 AND kind IN('ai.run','ai.watchdog')",
      [row.id],
    );
}
export async function lifecycleEvent(
  tx: TenantTx,
  row: any,
  type: string,
  payload: any,
) {
  const id = randomUUID(),
    publicSeq = String(BigInt(row.last_public_seq) + 1n);
  await tx.query(
    "INSERT INTO conversation_events(id,workspace_id,site_id,conversation_id,seq,public_seq,type,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
    [
      id,
      tx.workspaceId,
      row.site_id,
      row.id,
      row.next_seq,
      publicSeq,
      type,
      JSON.stringify(payload),
    ],
  );
  const updated = (
    await tx.query(
      "UPDATE conversations SET next_seq=next_seq+1,last_public_seq=$2,updated_at=now() WHERE id=$1 RETURNING *",
      [row.id, publicSeq],
    )
  ).rows[0];
  await enqueueEvent(tx, {
    id,
    type,
    aggregate_id: row.id,
    payload: { conversation_id: row.id, event_id: id },
    dedupe_key: id,
  });
  return updated;
}
export async function handoffAutopilot(
  tx: TenantTx,
  conversationId: string,
  reason: string,
  fence?: number,
) {
  const row = (
    await tx.query("SELECT * FROM conversations WHERE id=$1 FOR UPDATE", [
      conversationId,
    ])
  ).rows[0];
  if (
    !row ||
    row.handling_mode === "human_queue" ||
    (fence !== undefined &&
      (row.handling_mode !== "ai_active" || row.handling_version !== fence))
  )
    return row;
  const updated = (
    await tx.query(
      "UPDATE conversations SET handling_mode='human_queue',assignee_id=NULL,version=version+1,handling_version=handling_version+1 WHERE id=$1 RETURNING *",
      [conversationId],
    )
  ).rows[0];
  await cancelQueuedAutopilot(tx, conversationId);
  const latest = (
    await tx.query(
      "SELECT sender_kind FROM messages WHERE conversation_id=$1 AND visibility='public' ORDER BY seq DESC LIMIT 1",
      [conversationId],
    )
  ).rows[0];
  if (latest?.sender_kind === "visitor") await openServiceCycle(tx, updated);
  await scheduleAssignment(tx, updated);
  return lifecycleEvent(tx, updated, "conversation.handoff", { reason });
}
// Called in the visitor-message transaction: only metadata, no provider or budget calls.
export async function queueVisitorAutopilot(
  tx: TenantTx,
  row: any,
  triggerSeq: string,
  first: boolean,
) {
  const settings = (
    await tx.query(
      "SELECT s.* FROM site_ai_settings s JOIN memberships m ON m.id=s.approved_by AND m.workspace_id=s.workspace_id AND m.state='active' WHERE s.site_id=$1",
      [row.site_id],
    )
  ).rows[0];
  const gate =
    settings?.autopilot_enabled &&
    settings.approved_snapshot_sha256 &&
    settings.approved_knowledge_version === settings.knowledge_version;
  if (first && gate)
    row = (
      await tx.query(
        "UPDATE conversations SET handling_mode='ai_active' WHERE id=$1 RETURNING *",
        [row.id],
      )
    ).rows[0];
  if (row.handling_mode !== "ai_active") return row;
  if (!gate)
    return handoffAutopilot(
      tx,
      row.id,
      "ACTIVATION_REQUIRED",
      row.handling_version,
    );
  // A new visitor turn invalidates an older queued private draft. Persist only
  // release intent here; the accountant releases priced reservations separately.
  const stale = (
    await tx.query(
      "UPDATE ai_runs SET state='suppressed',finished_at=now(),error_code='NEW_VISITOR_TURN' WHERE conversation_id=$1 AND execution_kind='copilot' AND state='queued' RETURNING id",
      [row.id],
    )
  ).rows;
  for (const item of stale) {
    await tx.query(
      "INSERT INTO ai_usage_intents(workspace_id,run_id,kind,payload) SELECT workspace_id,run_id,'release','{\"proof\":\"NOT_STARTED\"}'::jsonb FROM ai_usage_reservations WHERE run_id=$1 AND state NOT IN('settled','released') ON CONFLICT(run_id) DO NOTHING",
      [item.id],
    );
    await tx.query(
      "UPDATE ai_call_ledger SET state='released' WHERE run_id=$1 AND NOT EXISTS(SELECT 1 FROM ai_usage_reservations WHERE run_id=$1)",
      [item.id],
    );
    await tx.query(
      "DELETE FROM scheduler_due WHERE ref_id=$1 AND kind IN('ai.run','ai.watchdog')",
      [item.id],
    );
  }
  const run = (
    await tx.query(
      `INSERT INTO ai_runs(workspace_id,site_id,conversation_id,request_key,requested_by,provider,trigger_seq,handling_version,knowledge_version,execution_kind,provider_identity,activation_snapshot_sha256,runtime_config,not_before,deadline_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'autopilot',$10,$11,$12,now()+interval'1 second',now()+interval'20 seconds')
 ON CONFLICT(conversation_id) WHERE state='queued' DO UPDATE SET runtime_config=EXCLUDED.runtime_config,activation_snapshot_sha256=EXCLUDED.activation_snapshot_sha256,provider=EXCLUDED.provider,requested_by=EXCLUDED.requested_by,provider_identity=EXCLUDED.provider_identity,trigger_seq=EXCLUDED.trigger_seq,handling_version=EXCLUDED.handling_version,knowledge_version=EXCLUDED.knowledge_version,not_before=EXCLUDED.not_before,deadline_at=EXCLUDED.deadline_at
 WHERE ai_runs.execution_kind='autopilot' AND NOT EXISTS(SELECT 1 FROM ai_call_ledger l WHERE l.run_id=ai_runs.id) RETURNING *`,
      [
        tx.workspaceId,
        row.site_id,
        row.id,
        randomUUID(),
        settings.approved_by,
        settings.provider,
        triggerSeq,
        row.handling_version,
        settings.knowledge_version,
        settings.approved_identity,
        settings.approved_snapshot_sha256,
        await runtimeConfig(tx, row.site_id),
      ],
    )
  ).rows[0];
  if (run)
    await tx.query(
      "INSERT INTO scheduler_due(workspace_id,kind,ref_id,due_at) VALUES($1,'ai.run',$2,$3),($1,'ai.watchdog',$2,$4::timestamptz-interval'1 second') ON CONFLICT(workspace_id,kind,ref_id) DO UPDATE SET due_at=EXCLUDED.due_at",
      [tx.workspaceId, run.id, run.not_before, run.deadline_at],
    );
  return row;
}
export async function publishAutopilot(
  tx: TenantTx,
  run: any,
  result: { answer: string; citation_ids: string[]; clarification?: boolean },
) {
  let row = (
    await tx.query("SELECT * FROM conversations WHERE id=$1 FOR UPDATE", [
      run.conversation_id,
    ])
  ).rows[0];
  if (
    row.handling_mode !== "ai_active" ||
    row.handling_version !== run.handling_version ||
    BigInt(row.last_ai_answered_trigger_seq ?? 0) >= BigInt(run.trigger_seq)
  )
    return;
  if (result.clarification && row.ai_clarification_count >= 1) {
    await handoffAutopilot(
      tx,
      row.id,
      "CLARIFICATION_LIMIT",
      run.handling_version,
    );
    return;
  }
  const message = (
    await tx.query(
      "INSERT INTO messages(workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,visibility,body,client_message_id,ai_run_id) VALUES($1,$2,$3,$4,$5,'ai','public',$6,$7,$7) ON CONFLICT(ai_run_id) WHERE sender_kind='ai' DO NOTHING RETURNING *",
      [
        tx.workspaceId,
        row.site_id,
        row.id,
        row.next_seq,
        String(BigInt(row.last_public_seq) + 1n),
        result.answer,
        run.id,
      ],
    )
  ).rows[0];
  if (!message) return;
  row = (
    await tx.query(
      "UPDATE conversations SET last_ai_answered_trigger_seq=$2,version=version+1,ai_clarification_count=CASE WHEN $3 THEN ai_clarification_count+1 ELSE 0 END WHERE id=$1 RETURNING *",
      [row.id, run.trigger_seq, result.clarification === true],
    )
  ).rows[0];
  await lifecycleEvent(tx, row, "message.created", { message });
}
