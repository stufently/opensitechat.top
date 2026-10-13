/**
 * Real upload plus a minimal 22-entity archive for validation-job tests.
 * Applies only db/import-validation.sql after attachmentDatabase.start().
 * Shared migrate already includes 0044. This helper does not reapply it.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import type { Pool } from "pg";
import { LocalStorage } from "../../../packages/adapters/src/storage/local.js";
import {
  CompositeStoragePort,
  PortabilitySpoolStorage,
} from "../../../packages/adapters/src/storage/portability-spool.js";
import { SelfhostProtocolQuota } from "../../../packages/adapters/src/portability/selfhost-protocol-quota.js";
import {
  PortabilityUploadStore,
  uploadRequesterHash,
} from "../../../packages/adapters/src/portability/upload-store.js";
import {
  openArchive,
  writeArchive,
} from "../../../packages/adapters/src/portability/zip.js";
import { withTenant } from "../../../packages/db/src/tenant-transaction.js";
import { attachmentDatabase } from "./database.js";
import {
  validateArchive,
  type ImportValidationResult,
} from "../../../packages/domain/src/portability/import-validation.js";
import {
  UploadService,
  type ServerArchiveRef,
} from "../../../packages/domain/src/portability/upload-service.js";
import {
  COMPOSITE_ENTITY_NAMES,
  ENTITY_NAMES,
  type EntityName,
  type ManifestV1,
} from "../../../packages/domain/src/portability/protocol/archive-types.js";

const PRIVATE_ROOT = "/var/tmp/task14-helper-validation-";
const FIXED_AT = "2026-10-13T00:00:00.000Z";
const SOURCE_WORKSPACE = "11111111-1111-4111-8111-111111111111";
const SOURCE_ORIGIN = "33333333-3333-4333-8333-333333333333";
const SOURCE_LEDGER = "18181818-1818-4181-8181-181818181818";
const ARCHIVE_ID = "17171717-1717-4171-8171-171717171717";
const MAX_UPLOAD = 67n * 1024n * 1024n;
const EMPTY_SHA = createHash("sha256").update(Buffer.alloc(0)).digest("hex");
const COMPOSITE = new Set<string>(COMPOSITE_ENTITY_NAMES);

export const RESULT_KEYS = [
  "archive_hash",
  "schema_version",
  "valid",
  "counts",
  "expanded_bytes",
  "materialized_file_bytes",
  "sites",
  "invitations",
  "knowledgeSources",
  "knowledgeChunks",
  "dialogsByUtcMonth",
  "warnings",
  "errors",
] as const;

export const CONTEXT_KEYS = [
  "id",
  "workspace_id",
  "kind",
  "state",
  "phase",
  "archive_ref",
  "archive_hash",
  "object_key",
  "bytes",
  "requester_membership_id",
  "target_owner_email",
] as const;

type Disposable = ReturnType<typeof attachmentDatabase>;

export type ValidationActor = {
  workspaceId: string;
  membershipId: string;
  userId: string;
  role: string;
  email: string;
};

export type PreparedUpload = {
  ref: ServerArchiveRef;
  uploadJobId: string;
  objectKey: string;
  spoolRoot: string;
  manifest: ManifestV1;
  zip: Uint8Array;
  requesterHash: string;
};

type BuiltArchive = {
  manifest: ManifestV1;
  zip: Uint8Array;
  sha256: string;
};

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function ndjson(rows: readonly Record<string, unknown>[]): Buffer {
  if (rows.length === 0) return Buffer.alloc(0);
  return Buffer.from(`${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

function webStream(chunk: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (chunk.byteLength > 0) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function workspaceRow(retentionDays: number): Record<string, unknown> {
  return {
    id: SOURCE_WORKSPACE,
    name: "SECRET_PAYLOAD_TOKEN",
    retention_days: retentionDays,
    pending_retention_days: null,
    retention_delete_after: null,
    created_at: FIXED_AT,
    updated_at: FIXED_AT,
  };
}

function manifestFor(
  workspaceBody: Buffer,
  retentionCounts: number,
): ManifestV1 {
  const entities = ENTITY_NAMES.map((name) => {
    const body = name === "workspace" ? workspaceBody : Buffer.alloc(0);
    return {
      name,
      path: `entities/${name}.ndjson`,
      count: name === "workspace" ? retentionCounts : 0,
      bytes: String(body.byteLength),
      sha256: sha256(body),
    };
  });
  const sourceIds: ManifestV1["source_ids"] = {};
  for (const name of ENTITY_NAMES) {
    if (COMPOSITE.has(name)) continue;
    sourceIds[name] = name === "workspace" ? [SOURCE_WORKSPACE] : [];
  }
  return {
    format: "opensitechat.workspace",
    schema_version: "1.0",
    archive_id: ARCHIVE_ID,
    created_at: FIXED_AT,
    source_app_version: "1.0.0",
    source: {
      workspace_id: SOURCE_WORKSPACE,
      origin_id: SOURCE_ORIGIN,
      ledger_id: SOURCE_LEDGER,
      snapshot_at: FIXED_AT,
      journal_head: { cursor: "0", digest: "ab".repeat(32) },
    },
    scope: { site_ids: [] },
    source_ids: sourceIds,
    entities,
    files: [],
    dropped_metadata: ["accounts", "tokens"],
  };
}

async function zipBytes(
  manifest: ManifestV1,
  workspaceBody: Buffer,
): Promise<BuiltArchive> {
  const bodies = new Map<EntityName, Buffer>(
    ENTITY_NAMES.map((name) => [
      name,
      name === "workspace" ? workspaceBody : Buffer.alloc(0),
    ]),
  );
  const handle = writeArchive({
    manifest,
    openEntity: (name) => webStream(bodies.get(name) ?? Buffer.alloc(0)),
    openFile: () => webStream(Buffer.alloc(0)),
  });
  const parts: Buffer[] = [];
  const reader = handle.stream.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    parts.push(Buffer.from(next.value));
  }
  const zip = Buffer.concat(parts);
  const completion = await handle.completion;
  if (
    completion.sha256 !== sha256(zip) ||
    completion.bytes !== BigInt(zip.byteLength)
  ) {
    throw new Error("archive writer completion did not match the bytes");
  }
  if (zip.byteLength > 64 * 1024)
    throw new Error("fixture archive is larger than a few KiB");
  return { manifest, zip, sha256: completion.sha256 };
}

export async function buildFixtureArchive(
  valid: boolean,
): Promise<BuiltArchive> {
  const row = workspaceRow(valid ? 365 : 0);
  const body = ndjson([row]);
  if (!valid && sha256(body) === EMPTY_SHA)
    throw new Error("invalid fixture produced an empty workspace");
  return zipBytes(manifestFor(body, 1), body);
}

export function sqlValidationResult(
  result: ImportValidationResult,
): Record<string, unknown> {
  const dialogs = Object.entries(result.dialogsByUtcMonth)
    .map(([month, count]) => ({ month, count }))
    .sort((left, right) =>
      left.month < right.month ? -1 : left.month > right.month ? 1 : 0,
    );
  const payload: Record<string, unknown> = {
    archive_hash: result.archive_hash,
    schema_version: result.schema_version,
    valid: result.valid,
    counts: result.counts,
    expanded_bytes: result.expanded_bytes,
    materialized_file_bytes: result.materialized_file_bytes,
    sites: result.sites,
    invitations: result.invitations,
    knowledgeSources: result.knowledgeSources,
    knowledgeChunks: result.knowledgeChunks,
    dialogsByUtcMonth: dialogs,
    warnings: [...result.warnings],
    errors: result.errors.map((issue) => {
      const stored: { code: string; entry?: string; line?: number } = {
        code: issue.code,
      };
      if (issue.entry !== undefined) stored.entry = issue.entry;
      if (issue.line !== undefined) stored.line = issue.line;
      return stored;
    }),
  };
  if (Object.hasOwn(payload, "preparation"))
    throw new Error("preparation leaked into the SQL result");
  return payload;
}

async function actorEmail(root: Pool, userId: string): Promise<string> {
  const row = await root.query<{ email: string }>(
    'SELECT email FROM "user" WHERE id = $1',
    [userId],
  );
  const email = row.rows[0]?.email;
  if (typeof email !== "string" || email.length === 0)
    throw new Error("owner email missing");
  return email;
}

export async function loadActor(
  db: Disposable,
  role: "owner" | "agent" | "admin" = "owner",
  workspaceId?: string,
): Promise<ValidationActor> {
  const { actor } = await db.member(role, workspaceId);
  return {
    workspaceId: actor.workspaceId,
    membershipId: actor.membershipId,
    userId: actor.userId,
    role: actor.role,
    email: await actorEmail(db.root, actor.userId),
  };
}

async function privateDir(): Promise<string> {
  const dir = await mkdtemp(PRIVATE_ROOT);
  await chmod(dir, 0o700);
  return dir;
}

export async function uploadFixtureArchive(
  db: Disposable,
  actor: ValidationActor,
  services: { stop(): Promise<void> }[],
  valid = true,
): Promise<PreparedUpload> {
  const built = await buildFixtureArchive(valid);
  const dir = await privateDir();
  const primary = `${dir}/primary`;
  const spoolRoot = `${dir}/spool`;
  let service: UploadService | undefined;
  services.push({
    stop: async () => {
      await service?.stop();
      await rm(dir, { recursive: true, force: true });
    },
  });
  const storage = new CompositeStoragePort({
    primary: new LocalStorage(primary),
    spool: new PortabilitySpoolStorage({ root: spoolRoot }),
  });
  const store = new PortabilityUploadStore(
    db.pool,
    db.jobs,
    new SelfhostProtocolQuota(),
    {
      hashingKey: db.config.hashingKey,
    },
  );
  service = new UploadService(storage, store, {
    originId: randomUUID(),
    maximumBytes: MAX_UPLOAD,
  });
  const ref = await service.accept(
    { body: webStream(built.zip) },
    {
      workspaceId: actor.workspaceId,
      membershipId: actor.membershipId,
      userId: actor.userId,
    },
  );
  if (
    ref.sha256 !== built.sha256 ||
    ref.compressed_bytes !== String(built.zip.byteLength)
  ) {
    throw new Error("upload receipt did not match the measured archive");
  }
  const stored = await db.root.query<{
    job_id: string;
    state: string;
    phase: string;
    archive_ref: string;
    object_state: string;
    object_key: string;
    bytes: string;
  }>(
    `SELECT j.id AS job_id, j.state, j.phase, j.archive_ref::text AS archive_ref,
            o.state AS object_state, o.object_key, j.processed_bytes::text AS bytes
       FROM public.portability_jobs j
       JOIN public.portability_objects o
         ON o.object_id = j.archive_ref AND o.job_id = j.id AND o.workspace_id = j.workspace_id
      WHERE j.workspace_id = $1::uuid AND j.kind = 'upload' AND j.archive_ref = $2::uuid`,
    [actor.workspaceId, ref.id],
  );
  if (stored.rows.length !== 1)
    throw new Error("completed upload row was not found");
  const row = stored.rows[0];
  if (row === undefined) throw new Error("completed upload row was not found");
  if (
    row.state !== "completed" ||
    row.phase !== "done" ||
    row.object_state !== "ready" ||
    row.archive_ref !== ref.id ||
    row.bytes !== ref.compressed_bytes
  ) {
    throw new Error("upload row is not a completed ready object");
  }
  const path = await storage.spool.pathForRead(row.object_key);
  const opened = await openArchive({ path, expectedArchiveHash: ref.sha256 });
  try {
    const checked = await validateArchive(opened, {
      archiveHash: ref.sha256,
      maxRows: 100,
      targetOwnerEmail: actor.email,
    });
    if (checked.valid !== valid || checked.archive_hash !== ref.sha256) {
      throw new Error("fixture validator did not reproduce the archive");
    }
  } catch (error) {
    await opened.close().catch(() => {});
    throw error;
  }
  return {
    ref,
    uploadJobId: row.job_id,
    objectKey: row.object_key,
    spoolRoot,
    manifest: built.manifest,
    zip: built.zip,
    requesterHash: uploadRequesterHash(db.config.hashingKey, actor.userId),
  };
}

export async function readValidatedArchive(
  upload: PreparedUpload,
  targetOwnerEmail: string,
): Promise<{ manifest: ManifestV1; result: Record<string, unknown> }> {
  const readerSpool = new PortabilitySpoolStorage({ root: upload.spoolRoot });
  const path = await readerSpool.pathForRead(upload.objectKey);
  const opened = await openArchive({
    path,
    expectedArchiveHash: upload.ref.sha256,
  });
  const measured = await validateArchive(opened, {
    archiveHash: upload.ref.sha256,
    maxRows: 100,
    targetOwnerEmail,
  });
  return { manifest: opened.manifest, result: sqlValidationResult(measured) };
}

export async function withImportValidation(
  run: (db: Disposable, services: { stop(): Promise<void> }[]) => Promise<void>,
): Promise<void> {
  const db = attachmentDatabase();
  const services: { stop(): Promise<void> }[] = [];
  const failures: unknown[] = [];
  let bodyFailed = false;
  let bodyError: unknown;
  try {
    await db.start();
    await run(db, services);
  } catch (error) {
    bodyFailed = true;
    bodyError = error;
  } finally {
    for (const service of services) {
      try {
        await service.stop();
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      await db.stop();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      bodyFailed ? [bodyError, ...failures] : failures,
      "import validation fixture cleanup failed",
    );
  }
  if (bodyFailed) throw bodyError;
}

export async function requestValidation(
  db: Disposable,
  actor: ValidationActor,
  uploadJobId: string,
  archiveHash: string,
  idempotency: string,
  requesterHash: string,
): Promise<string> {
  return withTenant(db.pool, actor.workspaceId, async (tx) => {
    const result = await tx.query<{ id: string }>(
      `SELECT public.portability_request_validation(
         $1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::text
       ) AS id`,
      [
        uploadJobId,
        archiveHash,
        idempotency,
        actor.membershipId,
        actor.userId,
        requesterHash,
      ],
    );
    const id = result.rows[0]?.id;
    if (typeof id !== "string")
      throw new Error("validation request returned no job");
    return id;
  });
}

export async function claimJob(
  db: Disposable,
): Promise<{ workspace_id: string; id: string; fence: number }> {
  const result = await db.jobs.query<{
    workspace_id: string;
    id: string;
    fence: number;
  }>("SELECT * FROM public.claim_portability_job()");
  if (result.rows.length !== 1)
    throw new Error("claim_portability_job did not return the validation job");
  const row = result.rows[0];
  if (row === undefined)
    throw new Error("claim_portability_job did not return the validation job");
  return row;
}

export async function workerContext(
  db: Disposable,
  workspaceId: string,
  jobId: string,
  fence: number,
): Promise<Record<string, unknown>> {
  return withTenant(db.jobs, workspaceId, async (tx) => {
    const result = await tx.query<{ context: Record<string, unknown> }>(
      "SELECT public.portability_import_worker_context($1::uuid, $2::integer) AS context",
      [jobId, fence],
    );
    const context = result.rows[0]?.context;
    if (
      context === null ||
      typeof context !== "object" ||
      Array.isArray(context)
    ) {
      throw new Error("worker context was not an object");
    }
    return context;
  });
}

export async function completeValidation(
  db: Disposable,
  workspaceId: string,
  jobId: string,
  fence: number,
  manifest: unknown,
  result: unknown,
): Promise<void> {
  await withTenant(db.jobs, workspaceId, async (tx) => {
    await tx.query(
      "SELECT public.portability_complete_validation($1::uuid, $2::integer, $3::jsonb, $4::jsonb)",
      [jobId, fence, JSON.stringify(manifest), JSON.stringify(result)],
    );
  });
}

export function sqlState(error: unknown): string {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && current !== null && typeof current === "object";
    depth += 1
  ) {
    if (
      "code" in current &&
      typeof (current as { code: unknown }).code === "string"
    ) {
      const code = (current as { code: string }).code;
      if (/^[0-9A-Z]{5}$/.test(code)) return code;
    }
    current =
      "cause" in current ? (current as { cause: unknown }).cause : undefined;
  }
  return "";
}

export async function expectSqlState(
  run: () => Promise<unknown>,
  code: string,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    const actual = sqlState(error);
    if (actual !== code)
      throw new Error(`expected SQLSTATE ${code}, got ${actual || "none"}`);
    return;
  }
  throw new Error(`expected SQLSTATE ${code}`);
}

export { EMPTY_SHA, SOURCE_LEDGER, SOURCE_ORIGIN, SOURCE_WORKSPACE };
