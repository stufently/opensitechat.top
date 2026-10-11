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

export type MessageInput = {
  client_message_id: string;
  body: string;
  attachment_ids: string[];
  visibility?: "public" | "private";
  expected_version?: number;
};
const scope = (actor: Actor) =>
  actor.kind === "visitor"
    ? `visitor:${actor.visitorId}`
    : `member:${actor.membershipId}`;
const hash = (input: unknown) =>
  createHash("sha256").update(JSON.stringify(input)).digest("hex");
const messageHash = (input: MessageInput) =>
  hash({
    body: input.body,
    attachment_ids: input.attachment_ids,
    visibility: input.visibility ?? "public",
  });
const internalKeys = new Set([
  "seq",
  "next_seq",
  "workspace_id",
  "visitor_id",
  "assignee_id",
  "sender_id",
  "handling_version",
  "last_ai_answered_trigger_seq",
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
  constructor(private pool: Pool) {}

  private transaction<T>(
    actor: Actor,
    fn: (tx: TenantTx, current: Actor) => Promise<T>,
    lock = false,
  ) {
    if (actor.kind === "member") return memberTx(this.pool, actor, fn, lock);
    return withTenant(this.pool, actor.workspaceId, async (tx) => {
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
      await tx.query("SELECT deleted_at FROM visitors WHERE id=$1", [
        row.visitor_id,
      ])
    ).rows[0];
    if (!visitor || visitor.deleted_at) throw new DomainError(404, "NOT_FOUND");
    return row;
  }

  private version(row: any, expected?: number) {
    if (expected !== row.version)
      throw new DomainError(409, "VERSION_CONFLICT", {
        current_version: row.version,
      });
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
    if (!input.body.trim() || [...input.body].length > 8000)
      throw new DomainError(422, "INVALID_MESSAGE");
    if (input.attachment_ids.length)
      throw new DomainError(422, "ATTACHMENTS_NOT_READY");
    if (actor.kind === "visitor" && input.visibility === "private")
      throw new DomainError(403, "FORBIDDEN");
    const visibility = input.visibility ?? "public",
      id = randomUUID();
    const publicSeq =
      visibility === "public" ? String(BigInt(row.last_public_seq) + 1n) : null;
    const message = (
      await tx.query(
        "INSERT INTO messages(id,workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,sender_id,visibility,body,client_message_id)VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)RETURNING *",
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
        ],
      )
    ).rows[0];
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
      "message.created",
      { message },
      visibility === "public",
    );
    const updated = (
      await tx.query(
        "UPDATE conversations SET version=version+1,handling_version=handling_version+$2 WHERE id=$1 RETURNING *",
        [row.id, actor.kind === "visitor" ? 1 : 0],
      )
    ).rows[0];
    return { message, conversation: updated, event: result.event };
  }

  async createConversation(
    actor: Actor,
    input: { first_message: MessageInput },
    key: string,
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
          return { conversation: row, message };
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
        const row = (
          await tx.query(
            "INSERT INTO conversations(workspace_id,site_id,visitor_id)VALUES($1,$2,$3)RETURNING *",
            [actor.workspaceId, actor.siteId, actor.visitorId],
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

  async sendMessage(actor: Actor, id: string, input: MessageInput) {
    return this.transaction(
      actor,
      async (tx, current) => {
        const initial = await this.conversation(tx, current, id);
        await tx.query("SELECT id FROM visitors WHERE id=$1 FOR UPDATE", [
          initial.visitor_id,
        ]);
        let row = await this.conversation(tx, current, id, true);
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
          return { message, conversation: row };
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
        return (
          await this.event(
            tx,
            updated,
            "conversation.assigned",
            { assigned: targetId !== null },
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
        return (
          await this.event(
            tx,
            updated,
            "conversation.status_changed",
            { status, resolution_no: updated.resolution_no },
            true,
          )
        ).conversation;
      },
      true,
    );
  }
}
