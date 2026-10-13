import type { Pool, PoolClient } from "pg";
import type { ActiveMemberIntent } from "../../../domain/src/portability/entities/history.js";
import {
  ExportSnapshotError,
  captureExportSnapshot,
  type CaptureExportInput,
  type ExportReadHit,
  type ExportReadRequest,
  type ExportTransaction,
  type SnapshotReceipt,
  type StagedExportRow,
} from "../../../domain/src/portability/export-snapshot.js";
import { ENTITY_NAMES } from "../../../domain/src/portability/protocol/archive-types.js";

/**
 * Ordinary archive snapshot on the injected osc_job pool.
 * Does not open a pool, end a pool, read the journal, or touch the filesystem.
 * Does not create or assert a source migration fence and is not a transfer.
 * operator.privacyEpoch is retained as untrusted compatibility metadata.
 * Freshness is the SQL job row: running state, staging phase, and fence.
 * Membership and user id belong to a later published-read call, not capture.
 * Session role flags are not authority.
 */

const CAPTURE_BUDGET_MS = 10_000;

const CORE_PAGE_SQL =
  "SELECT source_id, source_scope, created_at, sequence, payload, engagement, ready_key, file_bytes, has_more FROM public.portability_export_core_page($1::uuid, $2::integer, $3::text, $4::uuid, $5::integer)";

const HISTORY_PAGE_SQL =
  "SELECT source_id, source_scope, created_at, sequence, payload, actor_name, invitation_email, invitation_role, invitation_display_name, has_more FROM public.portability_export_history_page($1::uuid, $2::integer, $3::text, $4::text, $5::integer)";

const KNOWLEDGE_PAGE_SQL =
  "SELECT source_id, source_scope, created_at, sequence, payload, engagement, ready_key, file_bytes, has_more FROM public.portability_export_knowledge_page($1::uuid, $2::integer, $3::text, $4::text, $5::integer)";

const STAGE_SQL = `SELECT public.portability_export_stage_row(
     $1::uuid, $2::integer, $3::text, $4::bigint, $5::text, $6::uuid,
     $7::text, $8::bigint, $9::jsonb, $10::text, $11::integer, $12::text, $13::integer)`;

const FINISH_SQL =
  "SELECT public.portability_export_snapshot_finish($1::uuid, $2::integer, $3::jsonb, $4::integer)";

const SCOPE_SQL = `SELECT set_config('app.workspace_id', $1, true),
          set_config('statement_timeout', $2, true),
          set_config('idle_in_transaction_session_timeout', $3, true)`;

function assertFullRegistry(entities: readonly string[]): void {
  if (!Array.isArray(entities) || entities.length !== ENTITY_NAMES.length) {
    throw new ExportSnapshotError("export_entity_unsupported");
  }
  const seen = new Set<string>();
  for (const name of entities) {
    if (!(ENTITY_NAMES as readonly string[]).includes(name) || seen.has(name)) {
      throw new ExportSnapshotError("export_entity_unsupported");
    }
    seen.add(name);
  }
}

function boundedMs(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > CAPTURE_BUDGET_MS) {
    throw new ExportSnapshotError("export_limit");
  }
  return value;
}

function pgCode(error: unknown): string {
  if (typeof error !== "object" || error === null || !("code" in error))
    return "";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "";
}

function sanitize(error: unknown): never {
  if (error instanceof ExportSnapshotError) throw error;
  const code = pgCode(error);
  if (code === "42501") throw new ExportSnapshotError("export_denied");
  if (code === "22023") throw new ExportSnapshotError("export_input");
  if (code === "23505") throw new ExportSnapshotError("export_conflict");
  if (code === "25001") throw new ExportSnapshotError("export_isolation");
  if (code === "57014" || code === "55P03")
    throw new ExportSnapshotError("export_job_limit");
  throw new ExportSnapshotError("export_failed");
}

function connectBounded(pool: Pool, timeoutMs: number): Promise<PoolClient> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new ExportSnapshotError("export_job_limit"));
    }, timeoutMs);
    pool.connect().then(
      (client) => {
        if (settled) {
          client.release();
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(client);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function mapCore(row: Record<string, unknown>): ExportReadHit {
  return {
    family: "core",
    row: {
      sourceId: String(row.source_id),
      sourceScope: String(row.source_scope),
      createdAt: String(row.created_at),
      sequence: String(row.sequence),
      payload: row.payload as Record<string, unknown>,
      engagement: row.engagement ?? null,
      readyKey:
        row.ready_key === null || row.ready_key === undefined
          ? null
          : String(row.ready_key),
      fileBytes: BigInt(String(row.file_bytes)),
      hasMore: row.has_more === true,
    },
  };
}

function mapHistory(row: Record<string, unknown>): ExportReadHit {
  const email =
    row.invitation_email === null || row.invitation_email === undefined
      ? null
      : String(row.invitation_email);
  const invitationContext: ActiveMemberIntent | null =
    email === null
      ? null
      : {
          email,
          role: String(row.invitation_role) as ActiveMemberIntent["role"],
          display_name:
            row.invitation_display_name === null ||
            row.invitation_display_name === undefined
              ? null
              : String(row.invitation_display_name),
        };
  return {
    family: "history",
    row: {
      sourceId: String(row.source_id),
      sourceScope: String(row.source_scope),
      createdAt:
        row.created_at === null || row.created_at === undefined
          ? null
          : String(row.created_at),
      sequence:
        row.sequence === null || row.sequence === undefined
          ? null
          : String(row.sequence),
      payload: row.payload as Record<string, unknown>,
      actorName:
        row.actor_name === null || row.actor_name === undefined
          ? null
          : String(row.actor_name),
      invitationContext,
      hasMore: row.has_more === true,
    },
  };
}

function mapKnowledge(row: Record<string, unknown>): ExportReadHit {
  return {
    family: "knowledge",
    row: {
      sourceId: String(row.source_id),
      sourceScope: String(row.source_scope),
      createdAt:
        row.created_at === null || row.created_at === undefined
          ? null
          : String(row.created_at),
      sequence:
        row.sequence === null || row.sequence === undefined
          ? null
          : String(row.sequence),
      payload: row.payload as Record<string, unknown>,
      hasMore: row.has_more === true,
    },
  };
}

async function readPage(
  client: PoolClient,
  request: ExportReadRequest,
): Promise<readonly ExportReadHit[]> {
  if (request.family === "core") {
    const result = await client.query(CORE_PAGE_SQL, [
      request.jobId,
      request.fence,
      request.entity,
      request.cursor,
      request.statementTimeoutMs,
    ]);
    return result.rows.map((row: Record<string, unknown>) => mapCore(row));
  }
  if (request.family === "history") {
    const result = await client.query(HISTORY_PAGE_SQL, [
      request.jobId,
      request.fence,
      request.entity,
      request.cursor,
      request.statementTimeoutMs,
    ]);
    return result.rows.map((row: Record<string, unknown>) => mapHistory(row));
  }
  if (request.family === "knowledge") {
    const result = await client.query(KNOWLEDGE_PAGE_SQL, [
      request.jobId,
      request.fence,
      request.entity,
      request.cursor,
      request.statementTimeoutMs,
    ]);
    return result.rows.map((row: Record<string, unknown>) => mapKnowledge(row));
  }
  throw new ExportSnapshotError("export_family");
}

async function stageRow(
  client: PoolClient,
  jobId: string,
  fence: number,
  row: StagedExportRow,
  statementTimeoutMs: number,
): Promise<void> {
  await client.query(STAGE_SQL, [
    jobId,
    fence,
    row.entity,
    row.ordinal,
    row.sourceId,
    row.sourceScope,
    row.createdAt,
    row.sequence,
    JSON.stringify(row.payload),
    row.sha256,
    row.bytes,
    row.sourceObjectKey,
    statementTimeoutMs,
  ]);
}

export class PortabilityExportSnapshotStore {
  constructor(private readonly jobPool: Pool) {}

  async capture(input: CaptureExportInput): Promise<SnapshotReceipt> {
    assertFullRegistry(input.entities);
    const statementMs = boundedMs(input.limits.statementTimeoutMs);
    const idleMs = boundedMs(input.limits.jobTimeoutMs);
    if (statementMs > idleMs) throw new ExportSnapshotError("export_limit");
    const started = Date.now();
    const client = await connectBounded(this.jobPool, statementMs);
    let open = true;
    let commitAttempted = false;
    let destroy = false;
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await client.query(SCOPE_SQL, [
        input.workspaceId,
        String(statementMs),
        String(idleMs),
      ]);
      return await captureExportSnapshot(
        {
          runner: {
            async run<T>(
              work: (tx: ExportTransaction) => Promise<T>,
            ): Promise<T> {
              const receipt = (await work(client)) as SnapshotReceipt & T;
              await client.query(FINISH_SQL, [
                input.jobId,
                input.fence,
                JSON.stringify(receipt),
                statementMs,
              ]);
              if (input.signal?.aborted)
                throw new ExportSnapshotError("export_aborted");
              if (Date.now() - started >= input.limits.jobTimeoutMs) {
                throw new ExportSnapshotError("export_job_limit");
              }
              commitAttempted = true;
              await client.query("COMMIT");
              open = false;
              return receipt;
            },
          },
          reader: {
            readPage(_tx, request) {
              return readPage(client, request);
            },
          },
          stager: {
            stage(_tx, row) {
              return stageRow(
                client,
                input.jobId,
                input.fence,
                row,
                statementMs,
              );
            },
          },
        },
        input,
      );
    } catch (error) {
      if (open) {
        try {
          await client.query("ROLLBACK");
          if (commitAttempted) destroy = true;
        } catch {
          destroy = true;
        }
      }
      throw sanitize(error);
    } finally {
      client.release(destroy ? true : undefined);
    }
  }
}
