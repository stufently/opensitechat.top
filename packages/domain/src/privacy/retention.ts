import { deletedCommandHash, type DeletedCommandInput } from "./tombstones.js";
import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import {
  withTenant,
  type TenantTx,
} from "../../../db/src/tenant-transaction.js";
import { audit, memberTx } from "../workspaces/service.js";
import type { PrivacyService } from "./deletion.js";

const DAY = 86_400_000;
const READ =
  "SELECT retention_days, settings_version, pending_retention_days, retention_delete_after, mode FROM workspaces WHERE id=$1";

type Row = {
  retention_days: number;
  settings_version: number;
  pending_retention_days: number | null;
  retention_delete_after: Date | string | null;
  mode?: string;
};
export type RetentionView = ReturnType<typeof present>;

function present(row: Row) {
  const pending =
    row.pending_retention_days == null || row.retention_delete_after == null
      ? null
      : {
          days: Number(row.pending_retention_days),
          delete_after: new Date(row.retention_delete_after).toISOString(),
        };
  return {
    days: Number(row.retention_days),
    version: Number(row.settings_version),
    pending,
    export_warning: Boolean(pending),
  };
}

function assertDays(days: number, version: number) {
  if (
    !Number.isInteger(days) ||
    days < 1 ||
    days > 36500 ||
    !Number.isInteger(version)
  )
    throw new DomainError(422, "INVALID_RETENTION");
}

export class RetentionService {
  private stopped = false;
  private active: Promise<void> | null = null;

  constructor(
    private pool: Pool,
    private privacy: PrivacyService,
    private options: {
      hashingKey: string;
      now?: () => Date;
      blocked?: () => boolean | Promise<boolean>;
    },
  ) {}

  private now() {
    return this.options.now?.() ?? new Date();
  }

  async get(actor: Member) {
    return memberTx(this.pool, actor, async (tx, current) => {
      requireRole(current, "admin");
      const row = (await tx.query(READ, [current.workspaceId])).rows[0];
      if (!row) throw new DomainError(404, "NOT_FOUND");
      return present(row);
    });
  }

  async update(
    actor: Member,
    input: { days: number; expected_version: number },
  ) {
    assertDays(input.days, input.expected_version);
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        requireRole(current, "admin");
        const row = (await tx.query(READ, [current.workspaceId])).rows[0];
        if (!row) throw new DomainError(404, "NOT_FOUND");
        if (Number(row.settings_version) !== input.expected_version)
          throw new DomainError(409, "VERSION_CONFLICT");
        if (row.mode === "saas" && input.days > 90) {
          throw new DomainError(429, "QUOTA_EXCEEDED", {
            resource: "retentionDays",
          });
        }
        const active = Number(row.retention_days);
        let days = active;
        let pending: number | null = null;
        let deleteAfter: Date | null = null;
        if (input.days < active) {
          pending = input.days;
          deleteAfter =
            Number(row.pending_retention_days) === input.days &&
            row.retention_delete_after
              ? new Date(row.retention_delete_after)
              : new Date(this.now().getTime() + 14 * DAY);
        } else if (input.days > active) days = input.days;
        const updated = await tx.query(
          `UPDATE workspaces SET retention_days=$2, pending_retention_days=$3, retention_delete_after=$4, settings_version=settings_version+1 WHERE id=$1 AND settings_version=$5 RETURNING retention_days, settings_version, pending_retention_days, retention_delete_after`,
          [
            current.workspaceId,
            days,
            pending,
            deleteAfter,
            input.expected_version,
          ],
        );
        if (!updated.rows[0]) throw new DomainError(409, "VERSION_CONFLICT");
        await audit(tx, current, "retention.update", current.workspaceId);
        return present(updated.rows[0]);
      },
      true,
    );
  }

  async tick(jobs: Pool) {
    if (this.stopped || this.active) return;
    const run = this.sweep(jobs);
    this.active = run;
    try {
      await run;
    } finally {
      if (this.active === run) this.active = null;
    }
  }

  async stop() {
    this.stopped = true;
    if (this.active) await this.active;
  }

  private async sweep(jobs: Pool) {
    if (await this.options.blocked?.()) return;
    const excluded: string[] = [];
    for (let count = 0; count < 2 && !this.stopped; count++) {
      const listed = await jobs.query(
        "SELECT workspace_id AS id FROM due_retention_workspaces($1::int, $2::uuid[])",
        [100, excluded],
      );
      const workspaceId = listed.rows
        .flatMap((row) =>
          Array.isArray(row.id) ? row.id : row.id ? [row.id] : [],
        )
        .find((id) => !excluded.includes(id));
      if (!workspaceId) return;
      excluded.push(workspaceId);
      const item = await this.prepare(workspaceId);
      if (item)
        await this.privacy.requestRange(
          item.workspaceId,
          item.conversationId,
          item.cutoff,
          item.throughSeq,
          item.hashes,
        );
    }
  }

  private async prepare(workspaceId: string) {
    const now = this.now();
    return withTenant(this.pool, workspaceId, async (tx) => {
      const locked = await tx.query(
        "SELECT id FROM workspaces WHERE id=$1 AND lifecycle='active' FOR UPDATE",
        [workspaceId],
      );
      if (!locked.rows[0]) return null;
      const applied = await tx.query(
        `UPDATE workspaces SET retention_days=pending_retention_days, pending_retention_days=NULL, retention_delete_after=NULL, settings_version=settings_version+1 WHERE id=$1 AND pending_retention_days IS NOT NULL AND retention_delete_after<=$2 RETURNING retention_days`,
        [workspaceId, now],
      );
      const days = Number(
        applied.rows[0]?.retention_days ??
          (
            await tx.query(
              "SELECT retention_days FROM workspaces WHERE id=$1",
              [workspaceId],
            )
          ).rows[0]?.retention_days,
      );
      if (!Number.isInteger(days)) return null;
      const cutoff = new Date(now.getTime() - days * DAY);
      const found = await tx.query(
        "SELECT c.id FROM conversations c WHERE EXISTS(SELECT 1 FROM messages m WHERE m.conversation_id=c.id AND m.created_at<$1) ORDER BY c.id LIMIT 1 FOR UPDATE OF c",
        [cutoff],
      );
      const conversationId = found.rows[0]?.id as string | undefined;
      if (!conversationId) return null;
      const messages = await tx.query(
        "SELECT id, seq FROM messages WHERE workspace_id=$1 AND conversation_id=$2 AND created_at<$3 ORDER BY seq LIMIT 500",
        [workspaceId, conversationId, cutoff],
      );
      if (!messages.rows.length) return null;
      const ids = messages.rows.map((row) => row.id as string);
      return {
        workspaceId,
        conversationId,
        cutoff: cutoff.toISOString(),
        throughSeq: String(messages.rows[messages.rows.length - 1].seq),
        hashes: await this.commandHashes(tx, workspaceId, conversationId, ids),
      };
    });
  }

  private async commandHashes(
    tx: TenantTx,
    workspaceId: string,
    conversationId: string,
    ids: string[],
  ) {
    const dedup = await tx.query(
      "SELECT sender_scope, client_message_id FROM message_dedup WHERE workspace_id=$1 AND message_id=ANY($2::uuid[])",
      [workspaceId, ids],
    );
    const commands = await tx.query(
      "SELECT command, actor_scope, key FROM command_idempotency WHERE workspace_id=$1 AND result_ref->>'message_id'=ANY($2::text[])",
      [workspaceId, ids],
    );
    const hashes: string[] = [];
    const push = (input: DeletedCommandInput) => {
      const hash = deletedCommandHash(this.options.hashingKey, input);
      if (!hashes.includes(hash)) hashes.push(hash);
      if (hashes.length > 1000)
        throw new DomainError(503, "PRIVACY_HASH_BATCH_TOO_LARGE");
    };
    for (const row of dedup.rows)
      push({
        workspaceId,
        command: "message.send",
        conversationId,
        actorScope: String(row.sender_scope),
        key: String(row.client_message_id),
      });
    for (const row of commands.rows) {
      if (row.command === "conversation.create")
        push({
          workspaceId,
          command: "conversation.create",
          actorScope: String(row.actor_scope),
          key: String(row.key),
        });
      if (row.command === "message.send")
        push({
          workspaceId,
          command: "message.send",
          conversationId,
          actorScope: String(row.actor_scope),
          key: String(row.key),
        });
    }
    return hashes;
  }
}
