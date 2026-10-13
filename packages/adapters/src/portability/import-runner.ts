import { createHash, randomUUID } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import type { Pool } from "pg";
import { withTenant } from "../../../db/src/tenant-transaction.js";
import { openArchive } from "./zip.js";
import type { CompositeStoragePort } from "../storage/portability-spool.js";
import { LocalStorage } from "../storage/local.js";
import { S3Storage } from "../storage/s3.js";
import { validateArchive } from "../../../domain/src/portability/import-validation.js";
import { mapRetiredTombstone } from "../../../domain/src/portability/mapped-intents.js";
import {
  ENTITY_NAMES,
  type EntityName,
} from "../../../domain/src/portability/protocol/archive-types.js";
import type { ManifestV1 } from "../../../domain/src/portability/protocol/archive-types.js";
import { commandKeyId } from "../../../domain/src/privacy/tombstones.js";
import type { TombstonePort } from "../../../domain/src/ports/tombstones.js";
import type { PortabilityQuotaPort } from "../../../domain/src/ports/portability-quota.js";
import type { PrivacyService } from "../../../domain/src/privacy/deletion.js";
import type {
  MigrationAuthorityPort,
  MigrationSourceProof,
} from "../../../domain/src/ports/migration-authority.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const CURSOR_RE = /^(0|[1-9][0-9]{0,39})$/;
const LINE_MAX = 1024 * 1024;

export class ImportRunnerError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ImportRunnerError";
  }
}

type Claim = { workspaceId: string; jobId: string; fence: number };

type ImportContext = {
  id: string;
  workspace_id: string;
  fence: number;
  phase: "admit" | "staging" | "objects" | "apply";
  archive_ref: string;
  archive_hash: string;
  object_key: string | null;
  validation_manifest: ManifestV1;
  validation_result: {
    valid: boolean;
    counts: Record<EntityName, number>;
    materialized_file_bytes: string;
    sites: number;
    knowledgeSources: number;
    knowledgeChunks: number;
  };
  requester_membership_id: string;
  requester_user_id: string;
  target_owner_email: string;
  quota_reservation_id: string;
  requested_at: string;
  import_authority: MigrationSourceProof | null;
  import_stage_receipt: unknown;
};

type ActiveWriter = {
  writerId: string;
  originId: string;
  kind: "local" | "remote";
};

type RunnerOptions = {
  hashingKey: string;
  originId: string;
  journal: TombstonePort;
  privacy: PrivacyService;
  authority: MigrationAuthorityPort;
  heartbeatIntervalMs?: number;
  stopTimeoutMs?: number;
};

const CONTEXT_KEYS = [
  "archive_hash",
  "archive_ref",
  "fence",
  "id",
  "import_authority",
  "import_stage_receipt",
  "object_key",
  "phase",
  "quota_reservation_id",
  "requested_at",
  "requester_membership_id",
  "requester_user_id",
  "target_owner_email",
  "validation_manifest",
  "validation_result",
  "workspace_id",
] as const;

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ImportRunnerError("ABORTED");
}

function canonical(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map((item) => canonical(item)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function cursorAtLeast(left: string, right: string): boolean {
  return BigInt(left) >= BigInt(right);
}

function sameExceptThrough(
  stored: MigrationSourceProof,
  next: MigrationSourceProof,
): boolean {
  const keys: (keyof MigrationSourceProof)[] = [
    "retirementId",
    "sourceArtifactId",
    "archiveObjectId",
    "archiveHash",
    "targetWorkspaceId",
    "sourceWorkspaceId",
    "sourceOriginId",
    "sourceLedgerId",
    "requiredFrom",
    "snapshotAt",
    "snapshotHead",
    "sourceGateId",
  ];
  return keys.every((key) => canonical(stored[key]) === canonical(next[key]));
}

function parseContext(raw: unknown, claim: Claim): ImportContext {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ImportRunnerError("CONTEXT_INVALID");
  }
  const record = raw as Record<string, unknown>;
  const present = Object.keys(record).sort();
  if (
    present.length !== CONTEXT_KEYS.length ||
    CONTEXT_KEYS.some((key) => !Object.hasOwn(record, key))
  ) {
    throw new ImportRunnerError("CONTEXT_INVALID");
  }
  const phase = record.phase;
  if (
    phase !== "admit" &&
    phase !== "staging" &&
    phase !== "objects" &&
    phase !== "apply"
  ) {
    throw new ImportRunnerError("CONTEXT_INVALID");
  }
  const ctx: ImportContext = {
    id: String(record.id),
    workspace_id: String(record.workspace_id),
    fence: Number(record.fence),
    phase,
    archive_ref: String(record.archive_ref),
    archive_hash: String(record.archive_hash),
    object_key: record.object_key === null ? null : String(record.object_key),
    validation_manifest: record.validation_manifest as ManifestV1,
    validation_result:
      record.validation_result as ImportContext["validation_result"],
    requester_membership_id: String(record.requester_membership_id),
    requester_user_id: String(record.requester_user_id),
    target_owner_email: String(record.target_owner_email),
    quota_reservation_id: String(record.quota_reservation_id),
    requested_at: String(record.requested_at),
    import_authority: (record.import_authority ??
      null) as MigrationSourceProof | null,
    import_stage_receipt: record.import_stage_receipt,
  };
  if (
    ctx.id !== claim.jobId ||
    ctx.workspace_id !== claim.workspaceId ||
    ctx.fence !== claim.fence ||
    !UUID_RE.test(ctx.id) ||
    !UUID_RE.test(ctx.workspace_id) ||
    !HASH_RE.test(ctx.archive_hash) ||
    !UUID_RE.test(ctx.requester_membership_id) ||
    !UUID_RE.test(ctx.quota_reservation_id) ||
    ctx.target_owner_email.length < 1
  ) {
    throw new ImportRunnerError("CONTEXT_INVALID");
  }
  return ctx;
}

function verifyProof(
  proof: MigrationSourceProof,
  ctx: ImportContext,
  workspaceId: string,
): void {
  const manifest = ctx.validation_manifest;
  const source = manifest.source;
  if (
    !UUID_RE.test(proof.retirementId) ||
    !UUID_RE.test(proof.sourceArtifactId) ||
    !UUID_RE.test(proof.archiveObjectId) ||
    !UUID_RE.test(proof.targetWorkspaceId) ||
    !UUID_RE.test(proof.sourceWorkspaceId) ||
    !UUID_RE.test(proof.sourceOriginId) ||
    !UUID_RE.test(proof.sourceLedgerId) ||
    (proof.sourceGateId !== null && !UUID_RE.test(proof.sourceGateId)) ||
    !HASH_RE.test(proof.archiveHash) ||
    !CURSOR_RE.test(proof.snapshotHead.cursor) ||
    !CURSOR_RE.test(proof.through.cursor) ||
    !HASH_RE.test(proof.snapshotHead.digest) ||
    !HASH_RE.test(proof.through.digest)
  ) {
    throw new ImportRunnerError("PROOF_INVALID");
  }
  const snapshotAt = Temporal.Instant.from(proof.snapshotAt);
  const manifestAt = Temporal.Instant.from(source.snapshot_at);
  const requiredFrom = Temporal.Instant.from(proof.requiredFrom);
  if (
    proof.targetWorkspaceId !== workspaceId ||
    proof.targetWorkspaceId !== ctx.workspace_id ||
    proof.archiveHash !== ctx.archive_hash ||
    proof.archiveObjectId !== manifest.archive_id ||
    proof.archiveObjectId === ctx.archive_ref ||
    proof.sourceWorkspaceId !== source.workspace_id ||
    proof.sourceOriginId !== source.origin_id ||
    proof.sourceLedgerId !== source.ledger_id ||
    Temporal.Instant.compare(snapshotAt, manifestAt) !== 0 ||
    Temporal.Instant.compare(requiredFrom, snapshotAt) > 0 ||
    proof.snapshotHead.cursor !== source.journal_head.cursor ||
    proof.snapshotHead.digest !== source.journal_head.digest ||
    !cursorAtLeast(proof.through.cursor, proof.snapshotHead.cursor) ||
    (proof.through.cursor === proof.snapshotHead.cursor &&
      proof.through.digest !== proof.snapshotHead.digest)
  ) {
    throw new ImportRunnerError("PROOF_INVALID");
  }
}

async function* ndjsonLines(
  chunks: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let carry = "";
  for await (const chunk of chunks) {
    throwIfAborted(signal);
    if (chunk.byteLength > LINE_MAX)
      throw new ImportRunnerError("LINE_TOO_LONG");
    carry += decoder.decode(chunk, { stream: true });
    let newline = carry.indexOf("\n");
    while (newline >= 0) {
      const line = carry.slice(0, newline).replace(/\r$/, "");
      carry = carry.slice(newline + 1);
      if (line.length > LINE_MAX) throw new ImportRunnerError("LINE_TOO_LONG");
      if (line.length > 0) yield line;
      newline = carry.indexOf("\n");
    }
    if (carry.length > LINE_MAX) throw new ImportRunnerError("LINE_TOO_LONG");
  }
  carry += decoder.decode();
  if (carry.length > LINE_MAX) throw new ImportRunnerError("LINE_TOO_LONG");
  if (carry.length > 0) yield carry.replace(/\r$/, "");
}

function storageKindOf(storage: CompositeStoragePort): "local" | "remote" {
  if (storage.primary instanceof LocalStorage) return "local";
  if (storage.primary instanceof S3Storage) return "remote";
  throw new ImportRunnerError("STORAGE_KIND_UNKNOWN");
}

export class PortabilityImportRunner {
  private readonly heartbeatMs: number;
  private readonly stopTimeoutMs: number;
  private readonly storageKind: "local" | "remote";
  private inflight: Promise<void> | null = null;
  private inflightKey = "";
  private readonly lifetime = new AbortController();
  private readonly tasks = new Set<Promise<unknown>>();
  private readonly writers = new Set<ActiveWriter>();
  private claim: Claim | null = null;
  private closeReader: (() => Promise<void>) | null = null;
  private stopped = false;
  private stopPromise: Promise<void> | null = null;
  private operation: AbortController | null = null;
  private watchPromise: Promise<void> | null = null;
  private watchClosed = false;
  private wakeWatch: (() => void) | null = null;
  private disarm: (() => void) | null = null;

  constructor(
    private readonly tenantPool: Pool,
    private readonly jobPool: Pool,
    private readonly storage: CompositeStoragePort,
    private readonly quota: PortabilityQuotaPort,
    private readonly options: RunnerOptions,
  ) {
    const heartbeat = options.heartbeatIntervalMs ?? 1000;
    this.heartbeatMs = Math.min(Math.max(heartbeat, 1), 5000);
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5000;
    this.storageKind = storageKindOf(storage);
  }

  execute(claim: Claim, options?: { signal?: AbortSignal }): Promise<void> {
    const key = `${claim.workspaceId}:${claim.jobId}:${claim.fence}`;
    if (this.inflight) {
      if (this.inflightKey === key) return this.inflight;
      return Promise.reject(new ImportRunnerError("RUNNER_BUSY"));
    }
    if (this.stopped || this.lifetime.signal.aborted) {
      return Promise.reject(new ImportRunnerError("STOPPED"));
    }
    if (options?.signal?.aborted)
      return Promise.reject(new ImportRunnerError("ABORTED"));
    this.inflightKey = key;
    this.claim = claim;
    const run = this.run(claim, options?.signal).finally(() => {
      if (this.inflight === run) this.inflight = null;
    });
    this.inflight = run;
    this.track(run);
    return run;
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopped = true;
    this.lifetime.abort();
    this.wakeWatch?.();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new ImportRunnerError("STOP_TIMEOUT")),
        this.stopTimeoutMs,
      );
    });
    const drain = (async () => {
      const marked = this.markUnknown();
      this.track(marked);
      await marked;
      for (;;) {
        const pending = [...this.tasks];
        if (pending.length === 0) return;
        await Promise.allSettled(pending);
        if ([...this.tasks].every((task) => pending.includes(task))) return;
      }
    })();
    this.stopPromise = Promise.race([drain, deadline]).finally(() => {
      if (timer) clearTimeout(timer);
      this.stopPromise = null;
    }) as Promise<void>;
    return this.stopPromise;
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    if (this.tasks.has(promise)) return promise;
    this.tasks.add(promise);
    const observed = promise.then(
      () => {
        this.tasks.delete(promise);
      },
      () => {
        this.tasks.delete(promise);
      },
    );
    void observed;
    return promise;
  }

  private async markUnknown(): Promise<void> {
    const claim = this.claim;
    if (!claim) return;
    const writers = [...this.writers];
    await Promise.all(
      writers.map(async (writer) => {
        try {
          await withTenant(this.jobPool, claim.workspaceId, (tx) =>
            tx.query(
              "SELECT public.portability_writer_unknown($1::uuid,$2::integer,$3::uuid,$4::uuid)",
              [claim.jobId, claim.fence, writer.writerId, writer.originId],
            ),
          );
        } catch {
          /* A lost lease cannot be marked. The cap stays until a later drain. */
        }
      }),
    );
  }

  private async job<T>(
    workspaceId: string,
    fn: (tx: Parameters<Parameters<typeof withTenant>[2]>[0]) => Promise<T>,
  ): Promise<T> {
    return withTenant(this.jobPool, workspaceId, fn);
  }

  private async loadContext(claim: Claim): Promise<ImportContext> {
    const result = await this.job(claim.workspaceId, (tx) =>
      tx.query(
        "SELECT public.portability_import_context($1::uuid,$2::integer) AS ctx",
        [claim.jobId, claim.fence],
      ),
    );
    return parseContext(result.rows[0]?.ctx, claim);
  }

  private async heartbeat(claim: Claim, signal: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    await this.job(claim.workspaceId, (tx) =>
      tx.query("SELECT public.portability_heartbeat($1::uuid,$2::integer)", [
        claim.jobId,
        claim.fence,
      ]),
    );
    throwIfAborted(signal);
    await this.loadContext(claim);
  }

  private beginWatch(claim: Claim, signal: AbortSignal): void {
    this.watchClosed = false;
    const loop = this.watchLoop(claim, signal);
    this.watchPromise = loop;
    this.track(loop);
  }

  private async watchLoop(claim: Claim, signal: AbortSignal): Promise<void> {
    while (!this.watchClosed && !signal.aborted) {
      const beat = this.heartbeat(claim, signal);
      this.track(beat);
      try {
        await beat;
      } catch {
        if (!this.watchClosed && !signal.aborted && !this.stopped)
          this.operation?.abort();
        return;
      }
      if (this.watchClosed || signal.aborted) return;
      await this.pause(this.heartbeatMs);
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.operation?.signal.removeEventListener("abort", done);
        if (this.wakeWatch === done) this.wakeWatch = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakeWatch = done;
      this.operation?.signal.addEventListener("abort", done);
    });
  }

  private async endWatch(): Promise<void> {
    this.watchClosed = true;
    this.wakeWatch?.();
    const pending = this.watchPromise;
    if (!pending) return;
    await pending;
    if (this.watchPromise === pending) this.watchPromise = null;
  }

  private arm(outer: AbortSignal | undefined): AbortSignal {
    const op = new AbortController();
    this.operation = op;
    const abort = () => op.abort();
    if (this.lifetime.signal.aborted || outer?.aborted) {
      op.abort();
      return op.signal;
    }
    const onLife = () => abort();
    const onOuter = () => abort();
    this.lifetime.signal.addEventListener("abort", onLife);
    outer?.addEventListener("abort", onOuter);
    this.disarm = () => {
      this.lifetime.signal.removeEventListener("abort", onLife);
      outer?.removeEventListener("abort", onOuter);
      this.disarm = null;
    };
    return op.signal;
  }

  private async run(claim: Claim, outer?: AbortSignal): Promise<void> {
    const signal = this.arm(outer);
    this.beginWatch(claim, signal);
    let binding:
      | Awaited<ReturnType<MigrationAuthorityPort["acquire"]>>
      | undefined;
    try {
      throwIfAborted(signal);
      let ctx = await this.loadContext(claim);
      const manifest = ctx.validation_manifest;
      binding = await this.options.authority.acquire({
        targetWorkspaceId: claim.workspaceId,
        archiveHash: ctx.archive_hash,
        archiveObjectId: manifest.archive_id,
        signal,
      });
      throwIfAborted(signal);
      verifyProof(binding.proof, ctx, claim.workspaceId);
      await binding.assertCurrent();
      throwIfAborted(signal);
      if (ctx.import_authority) {
        if (!sameExceptThrough(ctx.import_authority, binding.proof)) {
          throw new ImportRunnerError("PROOF_IMMUTABLE");
        }
        if (
          canonical(ctx.import_authority.through) !==
          canonical(binding.proof.through)
        ) {
          await this.job(claim.workspaceId, (tx) =>
            tx.query(
              "SELECT public.portability_import_refresh_authority($1::uuid,$2::integer,$3::jsonb)",
              [claim.jobId, claim.fence, JSON.stringify(binding!.proof)],
            ),
          );
        }
      } else if (ctx.phase === "admit") {
        await this.job(claim.workspaceId, (tx) =>
          tx.query(
            "SELECT public.portability_import_admit($1::uuid,$2::integer,$3::jsonb)",
            [claim.jobId, claim.fence, JSON.stringify(binding!.proof)],
          ),
        );
      }
      ctx = await this.loadContext(claim);
      if (ctx.phase === "staging") {
        await binding.assertCurrent();
        throwIfAborted(signal);
        await this.capture(claim, ctx, signal);
        ctx = await this.loadContext(claim);
      }
      if (ctx.phase === "objects" || ctx.phase === "apply") {
        await this.replay(claim, ctx, binding, signal);
      }
      await binding.assertCurrent();
      throwIfAborted(signal);
      ctx = await this.loadContext(claim);
      if (
        canonical(ctx.import_authority?.through) !==
        canonical(binding.proof.through)
      ) {
        await this.job(claim.workspaceId, (tx) =>
          tx.query(
            "SELECT public.portability_import_refresh_authority($1::uuid,$2::integer,$3::jsonb)",
            [claim.jobId, claim.fence, JSON.stringify(binding!.proof)],
          ),
        );
        ctx = await this.loadContext(claim);
      }
      const sealed = await this.job(claim.workspaceId, (tx) =>
        tx.query<{ nonce: string }>(
          "SELECT public.portability_import_seal($1::uuid,$2::integer,$3::text) AS nonce",
          [claim.jobId, claim.fence, ctx.archive_hash],
        ),
      );
      const nonce = sealed.rows[0]?.nonce;
      if (!nonce) throw new ImportRunnerError("SEAL_FAILED");
      await this.endWatch();
      throwIfAborted(signal);
      await withTenant(this.tenantPool, claim.workspaceId, async (tx) => {
        throwIfAborted(signal);
        const activated = await tx.query<{ bytes: string }>(
          "SELECT public.portability_import_activate($1::uuid,$2::integer,$3::uuid,$4::uuid,$5::text) AS bytes",
          [
            claim.jobId,
            claim.fence,
            nonce,
            ctx.requester_membership_id,
            ctx.requester_user_id,
          ],
        );
        throwIfAborted(signal);
        await this.quota.commit(tx, {
          reservationId: ctx.quota_reservation_id,
          jobId: claim.jobId,
          actualBytes: String(activated.rows[0]?.bytes ?? ""),
        });
        throwIfAborted(signal);
      });
    } finally {
      await this.endWatch();
      this.disarm?.();
      if (this.operation?.signal === signal) this.operation = null;
      const close = this.closeReader;
      this.closeReader = null;
      if (close) {
        const closing = close().catch(() => undefined);
        this.track(closing);
        await closing;
      }
      if (binding) {
        const closing = binding.close();
        this.track(closing);
        await closing;
      }
    }
  }

  private async capture(
    claim: Claim,
    ctx: ImportContext,
    signal: AbortSignal,
  ): Promise<void> {
    if (!ctx.object_key) throw new ImportRunnerError("ARCHIVE_OBJECT_MISSING");
    throwIfAborted(signal);
    const path = await this.storage.spool.pathForRead(ctx.object_key, {
      signal,
    });
    const first = await openArchive({
      path,
      expectedArchiveHash: ctx.archive_hash,
      signal,
    });
    if (canonical(first.manifest) !== canonical(ctx.validation_manifest)) {
      await first.close();
      throw new ImportRunnerError("MANIFEST_MISMATCH");
    }
    const validated = await validateArchive(first, {
      archiveHash: ctx.archive_hash,
      maxRows: Number.MAX_SAFE_INTEGER,
      targetOwnerEmail: ctx.target_owner_email,
      signal,
    });
    if (!validated.valid) throw new ImportRunnerError("ARCHIVE_INVALID");
    if (
      canonical(validated.counts) !== canonical(ctx.validation_result.counts) ||
      validated.materialized_file_bytes !==
        ctx.validation_result.materialized_file_bytes ||
      validated.sites !== ctx.validation_result.sites ||
      validated.knowledgeSources !== ctx.validation_result.knowledgeSources ||
      validated.knowledgeChunks !== ctx.validation_result.knowledgeChunks
    ) {
      throw new ImportRunnerError("VALIDATION_MISMATCH");
    }
    const reader = await openArchive({
      path,
      expectedArchiveHash: ctx.archive_hash,
      signal,
    });
    this.closeReader = () => reader.close();
    try {
      for (const entity of ENTITY_NAMES) {
        throwIfAborted(signal);
        const present = reader.entries.some(
          (entry) => entry.kind === "entity" && entry.entity === entity,
        );
        if (!present) continue;
        let ordinal = 0;
        for await (const line of ndjsonLines(
          reader.open(`entities/${entity}.ndjson`),
          signal,
        )) {
          const payload = JSON.parse(line) as unknown;
          await this.job(claim.workspaceId, (tx) =>
            tx.query(
              "SELECT public.portability_import_stage($1::uuid,$2::integer,$3::text,$4::bigint,$5::jsonb)",
              [
                claim.jobId,
                claim.fence,
                entity,
                ordinal,
                JSON.stringify(payload),
              ],
            ),
          );
          ordinal += 1;
        }
      }
      await this.copyAttachments(claim, ctx, reader, signal);
      await this.job(claim.workspaceId, (tx) =>
        tx.query(
          "SELECT public.portability_import_finish_stage($1::uuid,$2::integer,$3::text)",
          [claim.jobId, claim.fence, ctx.archive_hash],
        ),
      );
    } finally {
      await reader.close();
      this.closeReader = null;
    }
  }

  private async copyAttachments(
    claim: Claim,
    _ctx: ImportContext,
    reader: Awaited<ReturnType<typeof openArchive>>,
    signal: AbortSignal,
  ): Promise<void> {
    let after = -1;
    for (;;) {
      throwIfAborted(signal);
      const page = await this.job(claim.workspaceId, (tx) =>
        tx.query<{
          ordinal: string;
          payload: {
            id?: string;
            sha256?: string;
            byte_size?: number;
            mime?: string;
          };
          import_object_id: string | null;
          object_key: string | null;
          object_state: string | null;
          object_sha256: string | null;
          object_bytes: string | null;
          writer_pending: boolean;
        }>(
          "SELECT ordinal, payload, import_object_id, object_key, object_state, object_sha256, object_bytes, writer_pending FROM public.portability_import_rows($1::uuid,$2::integer,$3::text,$4::bigint,$5::integer)",
          [claim.jobId, claim.fence, "attachments", after, 200],
        ),
      );
      if (page.rows.length === 0) return;
      for (const row of page.rows) {
        after = Number(row.ordinal);
        const sourceId = row.payload.id;
        const sha = row.payload.sha256;
        const declared = row.payload.byte_size;
        if (
          !sourceId ||
          !sha ||
          !HASH_RE.test(sha) ||
          typeof declared !== "number"
        ) {
          throw new ImportRunnerError("ATTACHMENT_INVALID");
        }
        if (
          row.object_state === "ready" &&
          row.object_key &&
          row.object_sha256 === sha
        ) {
          await this.verifyStored(row.object_key, sha, declared, signal);
          continue;
        }
        if (
          row.writer_pending ||
          row.object_state === "writing" ||
          row.object_state === "unknown"
        ) {
          throw new ImportRunnerError("PENDING");
        }
        if (
          row.import_object_id &&
          row.object_key &&
          row.object_state !== "ready"
        ) {
          await this.verifyStored(row.object_key, sha, declared, signal);
          throwIfAborted(signal);
          await this.bindAttachment(
            claim,
            sourceId,
            row.import_object_id,
            sha,
            declared,
          );
          continue;
        }
        const writerId = randomUUID();
        const objectId = randomUUID();
        const kind = this.storageKind;
        const registered = await this.job(claim.workspaceId, (tx) =>
          tx.query<{ writer_id: string; object_key: string }>(
            "SELECT writer_id, object_key FROM public.portability_import_register_attachment($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::text)",
            [
              claim.jobId,
              claim.fence,
              sourceId,
              writerId,
              objectId,
              this.options.originId,
              kind,
            ],
          ),
        );
        const writer = registered.rows[0];
        if (!writer) throw new ImportRunnerError("REGISTER_FAILED");
        const active: ActiveWriter = {
          writerId: writer.writer_id,
          originId: this.options.originId,
          kind,
        };
        this.writers.add(active);
        const measured = { sha: "", bytes: 0 };
        const stream = this.measuredStream(
          reader.open(`files/${sha}`),
          declared,
          signal,
          measured,
        );
        const put = this.storage.putStream(
          writer.object_key,
          stream,
          row.payload.mime ?? "application/octet-stream",
          {
            signal,
          },
        );
        this.track(put);
        let proved = false;
        try {
          await put;
          const matched = measured.sha === sha && measured.bytes === declared;
          if (kind === "remote" && (signal.aborted || !matched)) {
            await this.receiptUnknown(claim, active);
            throw signal.aborted
              ? new ImportRunnerError("ABORTED")
              : new ImportRunnerError("ATTACHMENT_MEASURE_MISMATCH");
          }
          await this.receiptTerminal(claim, active);
          if (signal.aborted) throw new ImportRunnerError("ABORTED");
          if (!matched)
            throw new ImportRunnerError("ATTACHMENT_MEASURE_MISMATCH");
          proved = true;
          await this.bindAttachment(
            claim,
            sourceId,
            objectId,
            measured.sha,
            measured.bytes,
          );
        } catch (error) {
          if (!proved && this.writers.has(active)) {
            if (kind === "local") await this.receiptTerminal(claim, active);
            else await this.receiptUnknown(claim, active);
          }
          throw error;
        }
      }
      if (page.rows.length < 200) return;
    }
  }

  private async receiptTerminal(
    claim: Claim,
    writer: ActiveWriter,
  ): Promise<void> {
    await this.job(claim.workspaceId, (tx) =>
      tx.query(
        "SELECT public.portability_writer_terminal($1::uuid,$2::integer,$3::uuid,$4::uuid)",
        [claim.jobId, claim.fence, writer.writerId, writer.originId],
      ),
    );
    this.writers.delete(writer);
  }

  private async receiptUnknown(
    claim: Claim,
    writer: ActiveWriter,
  ): Promise<void> {
    await this.job(claim.workspaceId, (tx) =>
      tx.query(
        "SELECT public.portability_writer_unknown($1::uuid,$2::integer,$3::uuid,$4::uuid)",
        [claim.jobId, claim.fence, writer.writerId, writer.originId],
      ),
    ).catch(() => undefined);
    this.writers.delete(writer);
  }

  private async bindAttachment(
    claim: Claim,
    sourceId: string,
    objectId: string,
    sha: string,
    bytes: number,
  ): Promise<void> {
    await this.job(claim.workspaceId, (tx) =>
      tx.query(
        "SELECT public.portability_import_bind_attachment($1::uuid,$2::integer,$3::text,$4::uuid,$5::text,$6::bigint)",
        [claim.jobId, claim.fence, sourceId, objectId, sha, bytes],
      ),
    );
  }

  private measuredStream(
    chunks: AsyncIterable<Uint8Array>,
    expected: number,
    signal: AbortSignal,
    measured: { sha: string; bytes: number },
  ): ReadableStream<Uint8Array> {
    const hash = createHash("sha256");
    let seen = 0;
    const iterator = chunks[Symbol.asyncIterator]();
    const fail = async (
      controller: ReadableStreamDefaultController<Uint8Array>,
      error: Error,
    ) => {
      await iterator.return?.(undefined).catch(() => undefined);
      controller.error(error);
    };
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (signal.aborted) {
          await fail(controller, new ImportRunnerError("ABORTED"));
          return;
        }
        const next = await iterator.next();
        if (next.done) {
          measured.sha = hash.digest("hex");
          measured.bytes = seen;
          controller.close();
          return;
        }
        const chunk = next.value;
        if (seen + chunk.byteLength > expected) {
          await fail(controller, new ImportRunnerError("ATTACHMENT_TOO_LARGE"));
          return;
        }
        seen += chunk.byteLength;
        hash.update(chunk);
        controller.enqueue(chunk);
      },
      async cancel() {
        await iterator.return?.(undefined);
      },
    });
  }

  private async verifyStored(
    key: string,
    sha: string,
    bytes: number,
    signal: AbortSignal,
  ): Promise<void> {
    const opened = await this.storage.open(key, { signal });
    const hash = createHash("sha256");
    let seen = 0;
    const reader = opened.getReader();
    let failed = false;
    try {
      for (;;) {
        throwIfAborted(signal);
        const next = await reader.read();
        if (next.done) break;
        seen += next.value.byteLength;
        if (seen > bytes) throw new ImportRunnerError("ATTACHMENT_TOO_LARGE");
        hash.update(next.value);
      }
    } catch (error) {
      failed = true;
      const closing = reader.cancel(error).catch(() => undefined);
      this.track(closing);
      await closing;
      throw error;
    } finally {
      if (!failed) reader.releaseLock();
    }
    if (seen !== bytes || hash.digest("hex") !== sha)
      throw new ImportRunnerError("ATTACHMENT_MEASURE_MISMATCH");
  }

  private async replay(
    claim: Claim,
    ctx: ImportContext,
    binding: Awaited<ReturnType<MigrationAuthorityPort["acquire"]>>,
    signal: AbortSignal,
  ): Promise<void> {
    const manifest = ctx.validation_manifest;
    const pins = {
      sourceWorkspaceId: binding.proof.sourceWorkspaceId,
      sourceOriginId: binding.proof.sourceOriginId,
      sourceLedgerId: binding.proof.sourceLedgerId,
      targetWorkspaceId: claim.workspaceId,
      targetOriginId: this.options.originId,
      targetCommandKeyId: commandKeyId(this.options.hashingKey),
      importJobId: claim.jobId,
      requestedAt: new Date(ctx.requested_at).toISOString(),
    };
    const lookup = {
      resolve: async (
        entity: "visitors" | "conversations",
        sourceId: string,
      ) => {
        const listed = manifest.source_ids?.[entity];
        if (!listed?.includes(sourceId))
          return { kind: "outside_archive" as const };
        const resolved = await this.job(claim.workspaceId, (tx) =>
          tx.query<{ id: string }>(
            "SELECT public.portability_import_resolve($1::uuid,$2::integer,$3::text,$4::text) AS id",
            [claim.jobId, claim.fence, entity, sourceId],
          ),
        );
        const id = resolved.rows[0]?.id;
        if (!id) throw new ImportRunnerError("LOOKUP_FAILED");
        return { kind: "mapped" as const, id };
      },
    };
    const pending: string[] = [];
    const drain = async () => {
      await this.options.privacy.reconcile(this.jobPool, { signal });
      for (const id of pending) {
        await this.job(claim.workspaceId, (tx) =>
          tx.query(
            "SELECT public.portability_import_replayed($1::uuid,$2::integer,$3::uuid)",
            [claim.jobId, claim.fence, id],
          ),
        );
      }
      pending.length = 0;
    };
    for await (const record of binding.records()) {
      throwIfAborted(signal);
      const mapped = await mapRetiredTombstone(pins, record, lookup, {
        signal,
      });
      if (mapped.kind !== "intent") continue;
      await this.job(claim.workspaceId, (tx) =>
        tx.query(
          "SELECT public.portability_import_associate_intent($1::uuid,$2::integer,$3::jsonb,$4::jsonb)",
          [
            claim.jobId,
            claim.fence,
            JSON.stringify(record),
            JSON.stringify(mapped.intent),
          ],
        ),
      );
      await this.options.journal.appendAndSync(mapped.intent, { signal });
      pending.push(mapped.intent.id);
      if (pending.length === 100) await drain();
    }
    await drain();
  }
}
