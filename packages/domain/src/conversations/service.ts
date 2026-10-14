import { AbuseAdmission } from "../sites/abuse.js";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  DomainError,
  type Actor,
  type Member,
} from "../../../contracts/src/common.js";
import {
  withTenant,
  type TenantTx,
} from "../../../db/src/tenant-transaction.js";
import { enqueueEvent } from "../../../adapters/src/queue/outbox.js";
import { assertVisitor } from "../identity/visitor.js";
import { memberTx } from "../workspaces/service.js";
import {
  queueVisitorAutopilot,
  cancelQueuedAutopilot,
  handoffAutopilot,
} from "../ai/autopilot.js";
import { openServiceCycle, closeServiceCycle } from "../reporting/sla.js";
import { scheduleAssignment } from "./assignment.js";
import { attachReadyImages } from "./attachments.js";
import { assertCommandNotDeleted } from "../privacy/tombstones.js";

export type MessageInput = {
  client_message_id: string;
  body: string;
  attachment_ids: string[];
  visibility?: "public" | "private";
  expected_version?: number;
  ai_run_id?: string;
  ai_source_changed_ack?: boolean;
};
export type ReceiptInput = {
  delivered_seq?: string;
  read_seq?: string;
  delivered_public_seq?: string;
  read_public_seq?: string;
};
const scope = (actor: Actor) =>
  actor.kind === "visitor"
    ? `visitor:${actor.visitorId}`
    : `member:${actor.membershipId}`;
const hash = (input: unknown) =>
  createHash("sha256").update(JSON.stringify(input)).digest("hex");
const admissionAttempt = (
  actor: Actor,
  command: string,
  key: string,
  conversation = "",
) => {
  const h = createHash("sha256")
    .update(`${scope(actor)}:${command}:${conversation}:${key}`)
    .digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const messageHash = (input: MessageInput) =>
  hash({
    body: input.body,
    attachment_ids: input.attachment_ids.toSorted(),
    visibility: input.visibility ?? "public",
    ai_run_id: input.ai_run_id ?? null,
    ai_source_changed_ack: input.ai_source_changed_ack ?? false,
  });
const internalKeys = new Set([
  "seq",
  "retention_floor",
  "next_seq",
  "workspace_id",
  "visitor_id",
  "assignee_id",
  "assignee_membership_id",
  "sender_id",
  "handling_version",
  "last_ai_answered_trigger_seq",
  "originating_membership_id",
  "ai_run_id",
  "ai_clarification_count",
]);
function visitorProjection<T>(value: T): T {
  if (Array.isArray(value)) return value.map(visitorProjection) as T;
  if (!value || typeof value !== "object" || value instanceof Date)
    return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !internalKeys.has(key))
      .map(([key, item]) => [key, visitorProjection(item)]),
  ) as T;
}

export class ConversationsService {
  constructor(
    private pool: Pool,
    private privacy?: { hashingKey: string },
    private admission?: { hashingKey: string },
  ) {}

  private transaction<T>(
    actor: Actor,
    fn: (tx: TenantTx, current: Actor) => Promise<T>,
    lock = false,
  ) {
    if (actor.kind === "member") return memberTx(this.pool, actor, fn, lock);
    return withTenant(this.pool, actor.workspaceId, async (tx) => {
      if (lock) {
        await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
          actor.workspaceId,
        ]);
        await tx.query("SELECT id FROM sites WHERE id=$1 FOR UPDATE", [
          actor.siteId,
        ]);
      }
      const visitor = await assertVisitor(tx, actor, lock);
      if (visitor.blocked_at) throw new DomainError(403, "VISITOR_BLOCKED");
      return fn(tx, actor);
    }).then(visitorProjection);
  }

  private async conversation(
    tx: TenantTx,
    actor: Actor,
    id: string,
    lock = false,
  ) {
    if (lock) {
      const ref = (
        await tx.query(
          "SELECT site_id,visitor_id FROM conversations WHERE id=$1",
          [id],
        )
      ).rows[0];
      if (!ref) throw new DomainError(404, "NOT_FOUND");
      await tx.query("SELECT id FROM sites WHERE id=$1 FOR UPDATE", [
        ref.site_id,
      ]);
      await tx.query("SELECT id FROM visitors WHERE id=$1 FOR UPDATE", [
        ref.visitor_id,
      ]);
    }
    const row = (
      await tx.query(
        `SELECT * FROM conversations WHERE id=$1 ${lock ? "FOR UPDATE" : ""}`,
        [id],
      )
    ).rows[0];
    if (
      !row ||
      (actor.kind === "visitor" &&
        (row.visitor_id !== actor.visitorId || row.site_id !== actor.siteId))
    )
      throw new DomainError(404, "NOT_FOUND");
    const visitor = (
      await tx.query({
        name: "osc.conversation.visitor-site.v1",
        text: "SELECT v.deleted_at,s.state FROM visitors v JOIN sites s ON s.id=v.site_id WHERE v.id=$1",
        values: [row.visitor_id],
      })
    ).rows[0];
    if (!visitor || visitor.deleted_at || visitor.state !== "active")
      throw new DomainError(404, "NOT_FOUND");
    return row;
  }

  private version(row: any, expected?: number) {
    if (expected !== row.version)
      throw new DomainError(409, "VERSION_CONFLICT", {
        current_version: row.version,
      });
  }

  private async messageImages(tx: TenantTx, messageId: string) {
    return (
      await tx.query(
        "SELECT id,state,mime,byte_size,width,height,sha256,filename,rejection_code FROM attachments WHERE message_id=$1 AND state='attached' ORDER BY ordinal,id",
        [messageId],
      )
    ).rows;
  }

  private async event(
    tx: TenantTx,
    row: any,
    type: string,
    payload: Record<string, unknown>,
    visible: boolean,
  ) {
    const id = randomUUID(),
      seq = row.next_seq,
      publicSeq = visible ? String(BigInt(row.last_public_seq) + 1n) : null;
    await tx.query(
      "INSERT INTO conversation_events(id,workspace_id,site_id,conversation_id,seq,public_seq,type,payload)VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
      [
        id,
        tx.workspaceId,
        row.site_id,
        row.id,
        seq,
        publicSeq,
        type,
        JSON.stringify(payload),
      ],
    );
    const next = (
      await tx.query(
        "UPDATE conversations SET next_seq=next_seq+1,last_public_seq=COALESCE($2,last_public_seq),updated_at=now()WHERE id=$1 RETURNING *",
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
    return {
      event: { id, seq, public_seq: publicSeq, type, payload },
      conversation: next,
    };
  }

  private async append(
    tx: TenantTx,
    actor: Actor,
    row: any,
    input: MessageInput,
  ) {
    if (
      (!input.body.trim() && !input.attachment_ids.length) ||
      [...input.body].length > 8000
    )
      throw new DomainError(422, "INVALID_MESSAGE");
    if (actor.kind === "visitor" && input.visibility === "private")
      throw new DomainError(403, "FORBIDDEN");
    if (
      (input.ai_run_id !== undefined ||
        input.ai_source_changed_ack !== undefined) &&
      (actor.kind !== "member" || input.visibility === "private")
    )
      throw new DomainError(403, "FORBIDDEN");
    if (input.ai_run_id) {
      const run = (
        await tx.query(
          "SELECT r.* FROM ai_runs r JOIN memberships m ON m.id=r.requested_by AND m.state='active' JOIN site_ai_settings s ON s.site_id=r.site_id AND s.provider=r.provider WHERE r.id=$1 AND r.conversation_id=$2 AND r.execution_kind='copilot' AND r.state='succeeded' AND r.handling_version=$3",
          [input.ai_run_id, row.id, row.handling_version],
        )
      ).rows[0];
      if (!run) throw new DomainError(404, "NOT_FOUND");
      const drift = (
        await tx.query(
          "SELECT 1 FROM ai_run_sources p LEFT JOIN knowledge_sources s ON s.id=p.source_id WHERE p.run_id=$1 AND (s.id IS NULL OR NOT s.published OR s.state<>'ready' OR s.current_version_id IS DISTINCT FROM p.source_version_id) LIMIT 1",
          [run.id],
        )
      ).rows.length;
      if (drift && input.ai_source_changed_ack !== true)
        throw new DomainError(409, "AI_SOURCE_CHANGED");
    }
    if (actor.kind === "visitor" && row.status === "pending")
      row = (
        await tx.query(
          "UPDATE conversations SET status='open' WHERE id=$1 RETURNING *",
          [row.id],
        )
      ).rows[0];
    if (actor.kind === "member" && input.visibility !== "private") {
      if (!row.assignee_id) {
        const target = (
          await tx.query(
            "SELECT capacity FROM memberships WHERE id=$1 AND state='active' FOR UPDATE",
            [actor.membershipId],
          )
        ).rows[0];
        const load = Number(
          (
            await tx.query(
              "SELECT count(*) FROM conversations WHERE assignee_id=$1 AND id<>$2 AND status IN('open','pending')",
              [actor.membershipId, row.id],
            )
          ).rows[0].count,
        );
        if (!target || load >= target.capacity)
          throw new DomainError(409, "AGENT_CAPACITY");
        await tx.query(
          "UPDATE memberships SET last_assigned_at=clock_timestamp() WHERE id=$1",
          [actor.membershipId],
        );
      }
      row = (
        await tx.query(
          "UPDATE conversations SET status='open',handling_mode='human_active',assignee_id=COALESCE(assignee_id,$2),handling_version=handling_version+CASE WHEN handling_mode<>'human_active' THEN 1 ELSE 0 END WHERE id=$1 RETURNING *",
          [row.id, actor.membershipId],
        )
      ).rows[0];
      await cancelQueuedAutopilot(tx, row.id);
    }
    const visibility = input.visibility ?? "public",
      id = randomUUID();
    const publicSeq =
      visibility === "public" ? String(BigInt(row.last_public_seq) + 1n) : null;
    const message = (
      await tx.query(
        "INSERT INTO messages(id,workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,sender_id,visibility,body,client_message_id,ai_run_id)VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)RETURNING *",
        [
          id,
          tx.workspaceId,
          row.site_id,
          row.id,
          row.next_seq,
          publicSeq,
          actor.kind === "visitor" ? "visitor" : "agent",
          actor.kind === "visitor" ? actor.visitorId : actor.membershipId,
          visibility,
          input.body,
          input.client_message_id,
          input.ai_run_id ?? null,
        ],
      )
    ).rows[0];
    message.attachments = await attachReadyImages(
      tx,
      actor,
      row,
      id,
      input.attachment_ids,
    );
    await tx.query(
      "INSERT INTO message_dedup(workspace_id,site_id,conversation_id,sender_scope,client_message_id,request_hash,message_id)VALUES($1,$2,$3,$4,$5,$6,$7)",
      [
        tx.workspaceId,
        row.site_id,
        row.id,
        scope(actor),
        input.client_message_id,
        messageHash(input),
        id,
      ],
    );
    const result = await this.event(
      tx,
      row,
      visibility === "private" ? "note.created" : "message.created",
      { message },
      visibility === "public",
    );
    let updated = (
      await tx.query(
        "UPDATE conversations SET version=version+1,handling_version=handling_version+$2 WHERE id=$1 RETURNING *",
        [row.id, actor.kind === "visitor" ? 1 : 0],
      )
    ).rows[0];
    if (actor.kind === "visitor")
      updated = await queueVisitorAutopilot(
        tx,
        updated,
        message.seq,
        Number(message.seq) === 1,
      );
    if (visibility === "public") {
      if (actor.kind === "visitor") await openServiceCycle(tx, updated);
      else await closeServiceCycle(tx, updated, true);
    }
    await scheduleAssignment(tx, updated);
    updated = (
      await tx.query("SELECT * FROM conversations WHERE id=$1", [updated.id])
    ).rows[0];
    return { message, conversation: updated, event: result.event };
  }

  async createConversation(
    actor: Actor,
    input: { first_message: MessageInput },
    key: string,
    context?: { clientIp: string; origin?: string },
  ) {
    if (actor.kind !== "visitor") throw new DomainError(403, "FORBIDDEN");
    return this.transaction(
      actor,
      async (tx, current) => {
        const requestHash = hash({
          client_message_id: input.first_message.client_message_id,
          message: messageHash(input.first_message),
        });
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          `${actor.workspaceId}:${scope(actor)}:create:${key}`,
        ]);
        await assertCommandNotDeleted(tx, this.privacy?.hashingKey, {
          workspaceId: tx.workspaceId,
          command: "conversation.create",
          actorScope: scope(current),
          key,
        });
        const old = (
          await tx.query(
            "SELECT * FROM command_idempotency WHERE actor_scope=$1 AND command='conversation.create'AND key=$2",
            [scope(actor), key],
          )
        ).rows[0];
        if (old) {
          if (old.request_hash !== requestHash)
            throw new DomainError(409, "IDEMPOTENCY_CONFLICT");
          const row = await this.conversation(
            tx,
            current,
            old.result_ref.conversation_id,
          );
          const message = (
            await tx.query("SELECT * FROM messages WHERE id=$1", [
              old.result_ref.message_id,
            ])
          ).rows[0];
          if (!message) throw new DomainError(410, "CONTENT_DELETED");
          message.attachments = await this.messageImages(tx, message.id);
          return { conversation: row, message };
        }
        if (this.admission) {
          if (!context) throw new DomainError(400, "INVALID_CLIENT_IP");
          const decision = await new AbuseAdmission(
            this.pool,
            this.admission.hashingKey,
          ).checkInTransaction(tx, {
            workspaceId: tx.workspaceId,
            siteId: actor.siteId,
            visitorId: actor.visitorId,
            attemptId: admissionAttempt(actor, "conversation.create", key),
            action: "conversation",
            clientIp: context.clientIp,
            origin: context.origin,
          });
          if (!decision.allowed)
            throw new DomainError(429, "RATE_LIMITED", decision);
        }
        const active = (
          await tx.query(
            "SELECT id FROM conversations WHERE visitor_id=$1 AND site_id=$2 AND status IN('open','pending')",
            [actor.visitorId, actor.siteId],
          )
        ).rows[0];
        if (active)
          throw new DomainError(409, "ACTIVE_CONVERSATION_EXISTS", {
            conversation_id: active.id,
          });
        const closed = (
          await tx.query(
            "SELECT id FROM conversations WHERE visitor_id=$1 AND site_id=$2 AND status IN('resolved','spam') ORDER BY resolved_at DESC NULLS LAST, created_at DESC, id DESC LIMIT 1",
            [actor.visitorId, actor.siteId],
          )
        ).rows[0];
        const row = (
          await tx.query(
            "INSERT INTO conversations(workspace_id,site_id,visitor_id,previous_id)VALUES($1,$2,$3,$4)RETURNING *",
            [
              actor.workspaceId,
              actor.siteId,
              actor.visitorId,
              closed?.id ?? null,
            ],
          )
        ).rows[0];
        const result = await this.append(tx, current, row, input.first_message);
        await tx.query(
          "INSERT INTO command_idempotency(workspace_id,actor_scope,command,key,request_hash,result_ref)VALUES($1,$2,'conversation.create',$3,$4,$5)",
          [
            actor.workspaceId,
            scope(actor),
            key,
            requestHash,
            JSON.stringify({
              conversation_id: row.id,
              message_id: result.message.id,
            }),
          ],
        );
        return result;
      },
      true,
    );
  }

  async sendMessage(
    actor: Actor,
    id: string,
    input: MessageInput,
    context?: { origin?: string },
  ) {
    return this.transaction(
      actor,
      async (tx, current) => {
        let row = await this.conversation(tx, current, id, true);
        await assertCommandNotDeleted(tx, this.privacy?.hashingKey, {
          workspaceId: tx.workspaceId,
          command: "message.send",
          conversationId: id,
          actorScope: scope(current),
          key: input.client_message_id,
        });
        const duplicate = (
          await tx.query(
            "SELECT * FROM message_dedup WHERE conversation_id=$1 AND sender_scope=$2 AND client_message_id=$3",
            [id, scope(current), input.client_message_id],
          )
        ).rows[0];
        if (duplicate) {
          if (duplicate.request_hash !== messageHash(input))
            throw new DomainError(409, "IDEMPOTENCY_CONFLICT");
          const message = (
            await tx.query("SELECT * FROM messages WHERE id=$1", [
              duplicate.message_id,
            ])
          ).rows[0];
          if (!message) throw new DomainError(410, "CONTENT_DELETED");
          message.attachments = await this.messageImages(tx, message.id);
          return { message, conversation: row };
        }
        if (this.admission && current.kind === "visitor") {
          const decision = await new AbuseAdmission(
            this.pool,
            this.admission.hashingKey,
          ).checkInTransaction(tx, {
            workspaceId: tx.workspaceId,
            siteId: current.siteId,
            visitorId: current.visitorId,
            sessionId: current.sessionId,
            attemptId: admissionAttempt(
              current,
              "message.send",
              input.client_message_id,
              id,
            ),
            action: "message",
            origin: context?.origin,
          });
          if (!decision.allowed)
            throw new DomainError(429, "RATE_LIMITED", decision);
        }
        if (current.kind === "member")
          this.version(row, input.expected_version);
        if (row.status === "spam")
          throw new DomainError(409, "CONVERSATION_CLOSED");
        if (row.status === "resolved" && input.visibility !== "private") {
          if (current.kind === "visitor") {
            if (Date.now() - new Date(row.resolved_at).getTime() > 7 * 86400000)
              throw new DomainError(409, "NEW_CONVERSATION_REQUIRED");
          }
          const active = (
            await tx.query(
              "SELECT id FROM conversations WHERE visitor_id=$1 AND site_id=$2 AND id<>$3 AND status IN('open','pending')",
              [row.visitor_id, row.site_id, id],
            )
          ).rows[0];
          if (active) throw new DomainError(409, "ACTIVE_CONVERSATION_EXISTS");
          if (current.kind === "member" && row.assignee_id) {
            const retained = (
              await tx.query(
                "SELECT capacity FROM memberships WHERE id=$1 AND state='active' FOR UPDATE",
                [row.assignee_id],
              )
            ).rows[0];
            if (!retained) throw new DomainError(404, "NOT_FOUND");
            const load = Number(
              (
                await tx.query(
                  "SELECT count(*) FROM conversations WHERE assignee_id=$1 AND id<>$2 AND status IN('open','pending')",
                  [row.assignee_id, id],
                )
              ).rows[0].count,
            );
            if (load >= retained.capacity)
              throw new DomainError(409, "AGENT_CAPACITY");
          }
          row = (
            await tx.query(
              "UPDATE conversations SET status='open',resolved_at=NULL,handling_mode=CASE WHEN $2 THEN 'human_queue' WHEN assignee_id IS NULL THEN 'human_queue'ELSE 'human_active'END,assignee_id=CASE WHEN $2 THEN NULL ELSE assignee_id END,handling_version=handling_version+1 WHERE id=$1 RETURNING *",
              [id, current.kind === "visitor"],
            )
          ).rows[0];
        }
        return this.append(tx, current, row, input);
      },
      true,
    );
  }

  getConversation(actor: Actor, id: string) {
    return this.transaction(actor, (tx, current) =>
      this.conversation(tx, current, id),
    );
  }
  async list(actor: Member, status?: string) {
    return memberTx(
      this.pool,
      actor,
      async (tx) =>
        (
          await tx.query(
            "SELECT c.*,ct.display_name,ct.email FROM conversations c JOIN visitors v ON v.id=c.visitor_id JOIN contacts ct ON ct.visitor_id=c.visitor_id WHERE v.deleted_at IS NULL AND($1::text IS NULL OR c.status=$1)ORDER BY c.updated_at DESC,c.id DESC LIMIT 100",
            [status ?? null],
          )
        ).rows,
    );
  }
  async active(actor: Actor) {
    if (actor.kind !== "visitor") throw new DomainError(403, "FORBIDDEN");
    return this.transaction(
      actor,
      async (tx) =>
        (
          await tx.query(
            "SELECT * FROM conversations WHERE visitor_id=$1 AND site_id=$2 AND status IN('open','pending')ORDER BY created_at DESC LIMIT 1",
            [actor.visitorId, actor.siteId],
          )
        ).rows[0] ?? null,
    );
  }
  async getEvents(actor: Actor, id: string, cursor: string) {
    if (!/^\d{1,19}$/.test(cursor) || BigInt(cursor) > 9223372036854775807n)
      throw new DomainError(400, "INVALID_CURSOR");
    return this.transaction(actor, async (tx, current) => {
      await this.conversation(tx, current, id);
      const column = current.kind === "visitor" ? "public_seq" : "seq";
      const rows = (
        await tx.query(
          `SELECT id,${column},type,payload,created_at FROM conversation_events WHERE conversation_id=$1 AND ${column}>$2 ORDER BY ${column} LIMIT 200`,
          [id, cursor],
        )
      ).rows;
      return {
        items: rows,
        next_cursor: rows.at(-1)?.[column] ?? cursor,
        has_more: rows.length === 200,
      };
    });
  }

  async getMessages(
    actor: Actor,
    id: string,
    input: { before_message_id?: string; limit?: number } = {},
  ) {
    const limit = input.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new DomainError(422, "INVALID_LIMIT");
    if (
      input.before_message_id &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        input.before_message_id,
      )
    )
      throw new DomainError(422, "INVALID_CURSOR");
    return this.transaction(actor, async (tx, current) => {
      await this.conversation(tx, current, id);
      const publicOnly = current.kind === "visitor";
      let before: string | null = null;
      if (input.before_message_id) {
        const row = (
          await tx.query(
            "SELECT seq FROM messages WHERE id=$1 AND conversation_id=$2 AND (NOT $3 OR visibility='public')",
            [input.before_message_id, id, publicOnly],
          )
        ).rows[0];
        if (!row) throw new DomainError(404, "NOT_FOUND");
        before = row.seq;
      }
      const rows = (
        await tx.query(
          "SELECT * FROM messages WHERE conversation_id=$1 AND (NOT $2 OR visibility='public') AND ($3::bigint IS NULL OR seq<$3) ORDER BY seq DESC LIMIT $4",
          [id, publicOnly, before, limit + 1],
        )
      ).rows;
      const items = rows.slice(0, limit).reverse();
      for (const message of items)
        message.attachments = await this.messageImages(tx, message.id);
      return {
        items,
        next_before_message_id:
          rows.length > limit ? (items[0].id as string) : null,
      };
    });
  }

  async updateReceipts(actor: Actor, id: string, input: ReceiptInput) {
    const member = actor.kind === "member";
    const keys = member
      ? (["delivered_seq", "read_seq"] as const)
      : (["delivered_public_seq", "read_public_seq"] as const);
    const valid = (value: unknown): value is string =>
      typeof value === "string" &&
      /^(0|[1-9][0-9]{0,18})$/.test(value) &&
      BigInt(value) <= 9223372036854775807n;
    const delivered = input[keys[0]],
      read = input[keys[1]];
    if (
      Object.keys(input).some(
        (key) => !(keys as readonly string[]).includes(key),
      ) ||
      !valid(delivered) ||
      !valid(read) ||
      BigInt(read) > BigInt(delivered)
    )
      throw new DomainError(422, "INVALID_RECEIPT");
    return this.transaction(
      actor,
      async (tx, current) => {
        const row = await this.conversation(tx, current, id, true);
        const head = member
          ? BigInt(row.next_seq) - 1n
          : BigInt(row.last_public_seq);
        if (BigInt(delivered) > head)
          throw new DomainError(422, "INVALID_RECEIPT");
        let publicDelivered = delivered,
          publicRead = read;
        if (member) {
          const mapping = (
            await tx.query(
              "SELECT COALESCE(max(public_seq)FILTER(WHERE seq<=$2),0)::text AS delivered,COALESCE(max(public_seq)FILTER(WHERE seq<=$3),0)::text AS read FROM conversation_events WHERE conversation_id=$1",
              [id, delivered, read],
            )
          ).rows[0];
          publicDelivered = mapping.delivered;
          publicRead = mapping.read;
        }
        await tx.query(
          `INSERT INTO read_positions(workspace_id,site_id,conversation_id,reader_kind,reader_id,delivered_public_seq,read_public_seq,delivered_seq,read_seq)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT(conversation_id,reader_kind,reader_id) DO UPDATE SET
           delivered_public_seq=GREATEST(read_positions.delivered_public_seq,EXCLUDED.delivered_public_seq),
           read_public_seq=GREATEST(read_positions.read_public_seq,EXCLUDED.read_public_seq),
           delivered_seq=GREATEST(read_positions.delivered_seq,EXCLUDED.delivered_seq),
           read_seq=GREATEST(read_positions.read_seq,EXCLUDED.read_seq)`,
          [
            tx.workspaceId,
            row.site_id,
            id,
            member ? "member" : "visitor",
            current.kind === "member"
              ? current.membershipId
              : current.visitorId,
            publicDelivered,
            publicRead,
            member ? delivered : "0",
            member ? read : "0",
          ],
        );
        // A transient hint carries no receipt values, private cursor or identity.
        await tx.query("SELECT pg_notify('osc_ephemeral',$1)", [
          JSON.stringify({
            workspace_id: tx.workspaceId,
            conversation_id: id,
            type: "receipt.updated",
          }),
        ]);
      },
      true,
    );
  }

  getReceipts(actor: Actor, id: string) {
    return this.transaction(actor, async (tx, current) => {
      await this.conversation(tx, current, id);
      const member = current.kind === "member";
      const rows = (
        await tx.query(
          "SELECT * FROM read_positions WHERE conversation_id=$1",
          [id],
        )
      ).rows;
      const own = rows.find(
        (row) =>
          row.reader_kind === (member ? "member" : "visitor") &&
          row.reader_id ===
            (current.kind === "member"
              ? current.membershipId
              : current.visitorId),
      );
      const peerRows = rows.filter(
        (row) => row.reader_kind === (member ? "visitor" : "member"),
      );
      const maximum = (key: string) =>
        peerRows
          .reduce(
            (value, row) =>
              BigInt(row[key]) > value ? BigInt(row[key]) : value,
            0n,
          )
          .toString();
      return {
        peer: {
          delivered_public_seq: maximum("delivered_public_seq"),
          read_public_seq: maximum("read_public_seq"),
        },
        own: {
          delivered_public_seq: own?.delivered_public_seq ?? "0",
          read_public_seq: own?.read_public_seq ?? "0",
          ...(member
            ? {
                delivered_seq: own?.delivered_seq ?? "0",
                read_seq: own?.read_seq ?? "0",
              }
            : {}),
        },
      };
    });
  }

  async updateTyping(
    actor: Actor,
    id: string,
    input: { active: boolean; visibility?: "public" | "private" },
  ) {
    if (
      typeof input.active !== "boolean" ||
      (input.visibility && !["public", "private"].includes(input.visibility))
    )
      throw new DomainError(422, "INVALID_TYPING");
    if (actor.kind === "visitor" && input.visibility === "private")
      throw new DomainError(403, "FORBIDDEN");
    return this.transaction(
      actor,
      async (tx, current) => {
        const row = await this.conversation(tx, current, id);
        const member = current.kind === "member";
        const result = await tx.query(
          `INSERT INTO typing_snapshots(workspace_id,site_id,conversation_id,reader_kind,reader_id,visitor_id,identity_version,audience,active,expires_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval'10 seconds')
         ON CONFLICT(conversation_id,reader_kind,reader_id) DO UPDATE SET audience=EXCLUDED.audience,active=EXCLUDED.active,expires_at=EXCLUDED.expires_at,updated_at=now()
         WHERE typing_snapshots.updated_at<now()-interval'2 seconds' OR typing_snapshots.active IS DISTINCT FROM EXCLUDED.active OR typing_snapshots.audience IS DISTINCT FROM EXCLUDED.audience`,
          [
            tx.workspaceId,
            row.site_id,
            id,
            member ? "member" : "visitor",
            current.kind === "member"
              ? current.membershipId
              : current.sessionId,
            current.kind === "visitor" ? current.visitorId : null,
            current.kind === "visitor" ? current.identityVersion : null,
            input.visibility === "private" ? "member" : "public",
            input.active,
          ],
        );
        if (result.rowCount)
          await tx.query("SELECT pg_notify('osc_ephemeral',$1)", [
            JSON.stringify({
              workspace_id: tx.workspaceId,
              conversation_id: id,
              type: "typing.updated",
            }),
          ]);
        await tx.query(
          "DELETE FROM typing_snapshots WHERE expires_at<now()-interval'1 day'",
        );
      },
      true,
    );
  }

  getTyping(actor: Actor, id: string) {
    return this.transaction(actor, async (tx, current) => {
      await this.conversation(tx, current, id);
      const result = (
        await tx.query({
          name: "osc.conversations.typing.v1",
          text: `SELECT EXISTS(SELECT 1 FROM typing_snapshots x WHERE x.conversation_id=$1 AND x.active AND x.expires_at>now()
         AND (x.reader_kind<>$2 OR x.reader_id<>$3) AND ($4 OR (x.audience='public' AND x.reader_kind='member'))
         AND ((x.reader_kind='member' AND EXISTS(SELECT 1 FROM memberships m WHERE m.id=x.reader_id AND m.state='active'))
           OR (x.reader_kind='visitor' AND EXISTS(SELECT 1 FROM visitor_sessions s JOIN visitors v ON v.id=s.visitor_id AND v.site_id=s.site_id
             WHERE s.id=x.reader_id AND s.visitor_id=x.visitor_id AND s.revoked_at IS NULL AND s.expires_at>now()
             AND s.identity_version=x.identity_version AND v.identity_version=x.identity_version AND v.deleted_at IS NULL AND v.blocked_at IS NULL)))) AS peer`,
          values: [
            id,
            current.kind,
            current.kind === "member"
              ? current.membershipId
              : current.sessionId,
            current.kind === "member",
          ],
        })
      ).rows[0];
      return { peer: result.peer as boolean };
    });
  }
  async handoff(
    actor: Actor,
    id: string,
    reason: string,
    expectedVersion?: number,
  ) {
    if (typeof reason !== "string" || !reason.trim() || reason.length > 200)
      throw new DomainError(422, "INVALID_HANDOFF_REASON");
    return this.transaction(
      actor,
      async (tx, current) => {
        const row = await this.conversation(tx, current, id, true);
        if (current.kind === "member" && row.handling_mode !== "human_queue")
          this.version(row, expectedVersion);
        return handoffAutopilot(tx, id, reason);
      },
      true,
    );
  }
  async assign(
    actor: Member,
    id: string,
    targetId: string | null,
    expected: number,
  ) {
    return this.transaction(
      actor,
      async (tx, current) => {
        if (current.kind !== "member") throw new DomainError(403, "FORBIDDEN");
        if (current.role === "agent" && targetId !== current.membershipId)
          throw new DomainError(403, "FORBIDDEN");
        const row = await this.conversation(tx, current, id, true);
        this.version(row, expected);
        if (!["open", "pending"].includes(row.status))
          throw new DomainError(409, "CONVERSATION_CLOSED");
        if (targetId) {
          const target = (
            await tx.query(
              "SELECT * FROM memberships WHERE id=$1 AND state='active'FOR UPDATE",
              [targetId],
            )
          ).rows[0];
          if (!target) throw new DomainError(404, "NOT_FOUND");
          const count = Number(
            (
              await tx.query(
                "SELECT count(*)FROM conversations WHERE assignee_id=$1 AND id<>$2 AND status IN('open','pending')",
                [targetId, id],
              )
            ).rows[0].count,
          );
          if (count >= target.capacity)
            throw new DomainError(409, "AGENT_CAPACITY");
        }
        const updated = (
          await tx.query(
            "UPDATE conversations SET assignee_id=$2,handling_mode=$3,version=version+1,handling_version=handling_version+1 WHERE id=$1 RETURNING *",
            [id, targetId, targetId ? "human_active" : "human_queue"],
          )
        ).rows[0];
        if (targetId)
          await tx.query(
            "UPDATE memberships SET last_assigned_at=clock_timestamp() WHERE id=$1",
            [targetId],
          );
        await cancelQueuedAutopilot(tx, id);
        await openServiceCycle(tx, updated);
        await scheduleAssignment(tx, updated);
        return (
          await this.event(
            tx,
            updated,
            "conversation.assigned",
            {
              assigned: targetId !== null,
              assignee_membership_id: targetId,
              originating_membership_id: current.membershipId,
            },
            true,
          )
        ).conversation;
      },
      true,
    );
  }
  async status(
    actor: Member,
    id: string,
    status: "open" | "pending" | "resolved" | "spam",
    expected: number,
  ) {
    return this.transaction(
      actor,
      async (tx, current) => {
        const row = await this.conversation(tx, current, id, true);
        this.version(row, expected);
        if (
          ["open", "pending"].includes(status) &&
          !["open", "pending"].includes(row.status)
        ) {
          const active = (
            await tx.query(
              "SELECT id FROM conversations WHERE visitor_id=$1 AND id<>$2 AND status IN('open','pending')",
              [row.visitor_id, id],
            )
          ).rows[0];
          if (active) throw new DomainError(409, "ACTIVE_CONVERSATION_EXISTS");
        }
        const updated = (
          await tx.query(
            "UPDATE conversations SET status=$2,version=version+1,handling_version=handling_version+1,resolved_at=CASE WHEN $2 IN('resolved','spam')THEN now()ELSE NULL END,resolution_no=resolution_no+CASE WHEN $2='resolved'AND status<>'resolved'THEN 1 ELSE 0 END WHERE id=$1 RETURNING *",
            [id, status],
          )
        ).rows[0];
        await cancelQueuedAutopilot(tx, id);
        const result = await this.event(
          tx,
          updated,
          "conversation.status_changed",
          { status, resolution_no: updated.resolution_no },
          true,
        );
        if (["resolved", "spam"].includes(status))
          await closeServiceCycle(tx, result.conversation, false);
        else if (["resolved", "spam"].includes(row.status)) {
          const reopened = (
            await tx.query(
              "UPDATE conversations SET handling_mode='human_queue',assignee_id=NULL WHERE id=$1 RETURNING *",
              [id],
            )
          ).rows[0];
          await openServiceCycle(tx, reopened, undefined, true);
        }
        const final = (
          await tx.query("SELECT * FROM conversations WHERE id=$1", [id])
        ).rows[0];
        await scheduleAssignment(tx, final);
        return final;
      },
      true,
    );
  }
}
