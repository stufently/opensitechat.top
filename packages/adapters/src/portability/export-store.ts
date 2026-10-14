import { randomUUID } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import type { Pool } from "pg";
import type { PortabilityQuotaPort } from "../../../domain/src/ports/portability-quota.js";
import {
  withTenant,
  type TenantTx,
} from "../../../db/src/tenant-transaction.js";
import {
  ENTITY_NAMES,
  type EntityName,
} from "../../../domain/src/portability/protocol/archive-types.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const DECIMAL_RE = /^(0|[1-9][0-9]*)$/;
const BYTE_CEILING = 10804527104n;
const PAGE_LIMIT = 200;
const ENTITY_SET = new Set<string>(ENTITY_NAMES);

export type ExportFailureCode =
  | "EXPORT_INTEGRITY"
  | "EXPORT_CANCELLED"
  | "EXPORT_IO_FAILED"
  | "EXPORT_LEASE_LOST";

export class ExportPublicationError extends Error {
  readonly code: ExportFailureCode;
  constructor(code: ExportFailureCode) {
    super(code);
    this.name = "ExportPublicationError";
    this.code = code;
  }
}

export interface ExportDownloadActor {
  readonly workspaceId: string;
  readonly membershipId: string;
  readonly userId: string;
}

export interface ExportDownloadProof {
  readonly objectKey: string;
  readonly sha256: string;
  readonly bytes: bigint;
  readonly expiresAt: string;
  readonly fence: number;
}

export interface ExportJobScope {
  readonly workspaceId: string;
  readonly jobId: string;
  readonly fence: number;
}

export interface ExportReceiptEntity {
  readonly name: EntityName;
  readonly count: number;
  readonly scanned: number;
  readonly bytes: string;
  readonly sha256: string;
}

export interface ExportSnapshotReceipt {
  readonly entities: readonly ExportReceiptEntity[];
  readonly totalRows: number;
  readonly scannedRows: number;
  readonly totalLineBytes: string;
  readonly totalUniqueFileBytes: string;
  readonly manifestAllowanceBytes: string;
  readonly totalArchiveBudgetBytes: string;
}

export interface ExportVerifiedReceipt {
  readonly objectId: string;
  readonly writerId: string;
  readonly originId: string;
  readonly hash: string;
  readonly bytes: bigint;
  readonly fence: number;
}

export interface ExportPublicationContext {
  readonly jobId: string;
  readonly workspaceId: string;
  readonly fence: number;
  readonly siteIds: readonly string[];
  readonly requesterMembershipId: string;
  readonly userId: string;
  readonly quotaReservationId: string;
  readonly temporaryByteCap: bigint;
  readonly sourceWorkspaceId: string;
  readonly sourceOriginId: string;
  readonly sourceLedgerId: string;
  readonly requiredFrom: string;
  readonly throughCursor: string;
  readonly throughDigest: string;
  readonly snapshotAt: string;
  readonly sourceGateId: string | null;
  readonly receipt: ExportSnapshotReceipt;
  readonly verified: ExportVerifiedReceipt | null;
}

export interface StagedExportPageRow {
  readonly entity: EntityName;
  readonly ordinal: number;
  readonly sourceId: string;
  readonly sourceScope: string;
  readonly createdAt: string | null;
  readonly sequence: string | null;
  readonly payload: unknown;
  readonly sha256: string;
  readonly bytes: number;
  readonly sourceObjectKey: string | null;
}

export interface ExportWriterReceipt {
  readonly writerId: string;
  readonly objectId: string;
  readonly objectKey: string;
  readonly originId: string;
}

/**
 * Job and tenant SQL for one captured export.
 * Pools are injected. No filesystem work and no pool construction here.
 * `portability_heartbeat` returns void; a resolved call is the live lease.
 */
export class PortabilityExportStore {
  constructor(
    private readonly tenantPool: Pool,
    private readonly jobPool: Pool,
    private readonly quota: PortabilityQuotaPort,
    readonly options: { readonly hashingKey: string },
  ) {
    if (
      typeof options?.hashingKey !== "string" ||
      options.hashingKey.length < 16 ||
      options.hashingKey.length > 256
    )
      throw new ExportPublicationError("EXPORT_IO_FAILED");
  }

  async context(scope: ExportJobScope): Promise<ExportPublicationContext> {
    this.assertScope(scope);
    const row = await this.job(scope.workspaceId, async (tx) => {
      const result = await tx.query<{ context: unknown }>(
        "SELECT public.portability_export_publication_context($1::uuid, $2::integer) AS context",
        [scope.jobId, scope.fence],
      );
      if (result.rows.length !== 1)
        throw new ExportPublicationError("EXPORT_LEASE_LOST");
      return result.rows[0]!.context;
    });
    return this.parseContext(row, scope);
  }

  async page(
    scope: ExportJobScope,
    context: ExportPublicationContext,
    entity: EntityName,
    afterOrdinal: number | null,
  ): Promise<readonly StagedExportPageRow[]> {
    this.assertScope(scope);
    this.assertSameJob(scope, context);
    if (!ENTITY_SET.has(entity))
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    if (
      afterOrdinal !== null &&
      (!Number.isSafeInteger(afterOrdinal) || afterOrdinal < 0)
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    const rows = await this.job(scope.workspaceId, async (tx) => {
      const result = await tx.query(
        `SELECT entity, ordinal, source_id, source_scope, created_at, seq, payload, sha256, bytes, source_object_key
           FROM public.portability_export_staged_page($1::uuid, $2::integer, $3::text, $4::bigint, $5::uuid, $6::text, $7::integer)`,
        [
          scope.jobId,
          scope.fence,
          entity,
          afterOrdinal,
          context.requesterMembershipId,
          context.userId,
          10_000,
        ],
      );
      return result.rows;
    });
    if (rows.length > PAGE_LIMIT)
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    return rows.map((row) => this.parsePageRow(row, entity));
  }

  /** Extends the 15s lease. The SQL function returns void. */
  async heartbeat(scope: ExportJobScope): Promise<void> {
    this.assertScope(scope);
    await this.job(scope.workspaceId, async (tx) => {
      await tx.query(
        "SELECT public.portability_heartbeat($1::uuid, $2::integer)",
        [scope.jobId, scope.fence],
      );
    });
  }

  async beginWriter(
    scope: ExportJobScope,
    originId: string,
  ): Promise<ExportWriterReceipt> {
    this.assertScope(scope);
    const origin = this.uuid(originId, "EXPORT_IO_FAILED");
    const writerId = randomUUID();
    const objectId = randomUUID();
    const registered = await this.job(scope.workspaceId, async (tx) => {
      const result = await tx.query<{ writer_id: string; object_key: string }>(
        `SELECT writer_id::text, object_key
           FROM public.portability_register_writer($1::uuid, $2::integer, $3::uuid, $4::uuid, 'export', $5::uuid, 'local')`,
        [scope.jobId, scope.fence, writerId, objectId, origin],
      );
      if (result.rows.length !== 1)
        throw new ExportPublicationError("EXPORT_LEASE_LOST");
      return result.rows[0]!;
    });
    const objectKey = `portability-spool/${scope.jobId}/${objectId}`;
    if (
      this.uuid(registered.writer_id, "EXPORT_LEASE_LOST") !== writerId ||
      registered.object_key !== objectKey
    )
      throw new ExportPublicationError("EXPORT_LEASE_LOST");
    return { writerId, objectId, objectKey, originId: origin };
  }

  async finishWriter(
    scope: ExportJobScope,
    writer: ExportWriterReceipt,
  ): Promise<void> {
    this.assertScope(scope);
    this.assertWriter(writer);
    await this.job(scope.workspaceId, async (tx) => {
      await tx.query(
        "SELECT public.portability_writer_terminal($1::uuid, $2::integer, $3::uuid, $4::uuid)",
        [scope.jobId, scope.fence, writer.writerId, writer.originId],
      );
    });
  }

  async unknownWriter(
    scope: ExportJobScope,
    writer: ExportWriterReceipt,
  ): Promise<void> {
    this.assertScope(scope);
    this.assertWriter(writer);
    await this.job(scope.workspaceId, async (tx) => {
      await tx.query(
        "SELECT public.portability_writer_unknown($1::uuid, $2::integer, $3::uuid, $4::uuid)",
        [scope.jobId, scope.fence, writer.writerId, writer.originId],
      );
    });
  }

  async sealAndPublish(
    scope: ExportJobScope,
    context: ExportPublicationContext,
    writer: ExportWriterReceipt,
    archive: { sha256: string; bytes: bigint },
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    this.assertScope(scope);
    this.assertSameJob(scope, context);
    this.assertWriter(writer);
    this.throwIfAborted(options?.signal);
    if (
      writer.objectKey !== `portability-spool/${scope.jobId}/${writer.objectId}`
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    const sha256 = this.hash(archive?.sha256);
    if (
      typeof archive?.bytes !== "bigint" ||
      archive.bytes < 1n ||
      archive.bytes > context.temporaryByteCap
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    await this.job(scope.workspaceId, async (tx) => {
      this.throwIfAborted(options?.signal);
      await tx.query(
        "SELECT public.portability_writer_terminal($1::uuid, $2::integer, $3::uuid, $4::uuid)",
        [scope.jobId, scope.fence, writer.writerId, writer.originId],
      );
      this.throwIfAborted(options?.signal);
      await tx.query(
        "SELECT public.portability_export_record_verified($1::uuid, $2::integer, $3::uuid, $4::uuid, $5::uuid, $6::text, $7::bigint)",
        [
          scope.jobId,
          scope.fence,
          writer.objectId,
          writer.writerId,
          writer.originId,
          sha256,
          archive.bytes.toString(),
        ],
      );
      this.throwIfAborted(options?.signal);
    });
    await this.publishVerified(
      scope,
      context,
      { sha256, bytes: archive.bytes },
      options,
    );
  }

  async publishVerified(
    scope: ExportJobScope,
    context: ExportPublicationContext,
    archive: { sha256: string; bytes: bigint },
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    this.assertScope(scope);
    this.assertSameJob(scope, context);
    this.throwIfAborted(options?.signal);
    const sha256 = this.hash(archive?.sha256);
    if (
      typeof archive?.bytes !== "bigint" ||
      archive.bytes < 1n ||
      archive.bytes > context.temporaryByteCap
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    if (
      context.verified !== null &&
      (context.verified.hash !== sha256 ||
        context.verified.bytes !== archive.bytes ||
        context.verified.fence > scope.fence)
    ) {
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    }
    await this.tenant(scope.workspaceId, async (tx) => {
      this.throwIfAborted(options?.signal);
      await tx.query(
        "SELECT id FROM public.workspaces WHERE id = $1::uuid FOR UPDATE",
        [scope.workspaceId],
      );
      await this.quota.bindArchive(tx, {
        reservationId: context.quotaReservationId,
        jobId: scope.jobId,
        archiveHash: sha256,
      });
      await this.quota.commit(tx, {
        reservationId: context.quotaReservationId,
        jobId: scope.jobId,
        actualBytes: archive.bytes.toString(),
      });
      this.throwIfAborted(options?.signal);
      await tx.query(
        "SELECT public.portability_export_publish($1::uuid, $2::integer, $3::uuid, $4::text)",
        [
          scope.jobId,
          scope.fence,
          context.requesterMembershipId,
          context.userId,
        ],
      );
      await tx.query(
        "SELECT public.portability_settle_temporary_hold($1::uuid,$2::integer)",
        [scope.jobId, scope.fence],
      );
      this.throwIfAborted(options?.signal);
    });
  }

  async fail(scope: ExportJobScope, code: ExportFailureCode): Promise<void> {
    this.assertScope(scope);
    if (
      code !== "EXPORT_INTEGRITY" &&
      code !== "EXPORT_CANCELLED" &&
      code !== "EXPORT_IO_FAILED" &&
      code !== "EXPORT_LEASE_LOST"
    ) {
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    }
    await this.job(scope.workspaceId, async (tx) => {
      await tx.query(
        "SELECT public.portability_export_fail($1::uuid, $2::integer, $3::text)",
        [scope.jobId, scope.fence, code],
      );
    });
  }

  async download(
    actor: ExportDownloadActor,
    jobId: string,
  ): Promise<ExportDownloadProof> {
    const workspaceId = this.uuid(actor?.workspaceId, "EXPORT_LEASE_LOST");
    const membershipId = this.uuid(actor?.membershipId, "EXPORT_LEASE_LOST");
    const userId = this.user(actor?.userId);
    const id = this.uuid(jobId, "EXPORT_LEASE_LOST");
    const proof = await this.tenant(workspaceId, async (tx) => {
      const result = await tx.query<{ proof: unknown }>(
        "SELECT public.portability_export_download($1::uuid, $2::uuid, $3::text) AS proof",
        [id, membershipId, userId],
      );
      if (result.rows.length !== 1)
        throw new ExportPublicationError("EXPORT_LEASE_LOST");
      return result.rows[0]!.proof;
    });
    return this.parseDownload(proof, id);
  }

  private async job<T>(
    workspaceId: string,
    fn: (tx: TenantTx) => Promise<T>,
  ): Promise<T> {
    try {
      return await withTenant(this.jobPool, workspaceId, fn);
    } catch (error) {
      throw this.safe(error);
    }
  }

  private async tenant<T>(
    workspaceId: string,
    fn: (tx: TenantTx) => Promise<T>,
  ): Promise<T> {
    try {
      return await withTenant(this.tenantPool, workspaceId, fn);
    } catch (error) {
      throw this.safe(error);
    }
  }

  private safe(error: unknown): ExportPublicationError {
    if (error instanceof ExportPublicationError) return error;
    const code = sqlState(error);
    if (code === "42501" || code === "28000" || code === "57014")
      return new ExportPublicationError("EXPORT_LEASE_LOST");
    if (code === "23505" || code === "22023" || code === "23514")
      return new ExportPublicationError("EXPORT_INTEGRITY");
    if (code === "55P03" || code === "40001" || code === "40P01")
      return new ExportPublicationError("EXPORT_IO_FAILED");
    return new ExportPublicationError("EXPORT_IO_FAILED");
  }

  private parseContext(
    value: unknown,
    scope: ExportJobScope,
  ): ExportPublicationContext {
    const row = record(value);
    const jobId = this.uuid(text(row, "job_id"), "EXPORT_INTEGRITY");
    const workspaceId = this.uuid(
      text(row, "workspace_id"),
      "EXPORT_INTEGRITY",
    );
    const fence = integer(row.fence);
    if (
      jobId !== scope.jobId ||
      workspaceId !== scope.workspaceId ||
      fence !== scope.fence
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    const siteIds = uuidArray(row.site_ids);
    const cap = decimal(text(row, "temporary_byte_cap"), BYTE_CEILING);
    if (cap < 1n) throw new ExportPublicationError("EXPORT_INTEGRITY");
    const gate =
      row.source_gate_id === null
        ? null
        : this.uuid(text(row, "source_gate_id"), "EXPORT_INTEGRITY");
    return {
      jobId,
      workspaceId,
      fence,
      siteIds,
      requesterMembershipId: this.uuid(
        text(row, "requester_membership_id"),
        "EXPORT_INTEGRITY",
      ),
      userId: this.user(text(row, "user_id")),
      quotaReservationId: this.uuid(
        text(row, "quota_reservation_id"),
        "EXPORT_INTEGRITY",
      ),
      temporaryByteCap: cap,
      sourceWorkspaceId: this.uuid(
        text(row, "source_workspace_id"),
        "EXPORT_INTEGRITY",
      ),
      sourceOriginId: this.uuid(
        text(row, "source_origin_id"),
        "EXPORT_INTEGRITY",
      ),
      sourceLedgerId: this.uuid(
        text(row, "source_ledger_id"),
        "EXPORT_INTEGRITY",
      ),
      requiredFrom: instant(row.required_from),
      throughCursor: cursor(text(row, "through_cursor")),
      throughDigest: this.hash(text(row, "through_digest")),
      snapshotAt: instant(row.snapshot_at),
      sourceGateId: gate,
      receipt: parseReceipt(row.snapshot_receipt),
      verified: parseVerified(row.export_verified, cap, fence),
    };
  }

  private parsePageRow(
    value: unknown,
    entity: EntityName,
  ): StagedExportPageRow {
    const row = record(value);
    if (text(row, "entity") !== entity)
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    const ordinal = integer(row.ordinal);
    const bytes = integer(row.bytes);
    if (bytes < 1 || bytes > 1_048_576)
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    const sourceObjectKey =
      row.source_object_key === null
        ? null
        : storageKey(text(row, "source_object_key"));
    return {
      entity,
      ordinal,
      sourceId: boundedText(text(row, "source_id"), 512),
      sourceScope: this.uuid(text(row, "source_scope"), "EXPORT_INTEGRITY"),
      createdAt:
        row.created_at === null
          ? null
          : microTimestamp(text(row, "created_at")),
      sequence:
        row.seq === null
          ? null
          : cursor(
              typeof row.seq === "number" ? String(row.seq) : text(row, "seq"),
            ),
      payload: row.payload,
      sha256: this.hash(text(row, "sha256")),
      bytes,
      sourceObjectKey,
    };
  }

  private parseDownload(value: unknown, jobId: string): ExportDownloadProof {
    const row = record(value);
    const objectKey = text(row, "object_key");
    const prefix = `portability-spool/${jobId}/`;
    if (!objectKey.startsWith(prefix))
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    const objectId = objectKey.slice(prefix.length);
    if (this.uuid(objectId, "EXPORT_INTEGRITY") !== objectId)
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    const bytes = decimal(text(row, "bytes"), BYTE_CEILING);
    if (bytes < 1n) throw new ExportPublicationError("EXPORT_INTEGRITY");
    return {
      objectKey,
      sha256: this.hash(text(row, "sha256")),
      bytes,
      expiresAt: instant(row.expires_at),
      fence: integer(row.fence),
    };
  }

  private assertScope(scope: ExportJobScope): void {
    this.uuid(scope?.workspaceId, "EXPORT_LEASE_LOST");
    this.uuid(scope?.jobId, "EXPORT_LEASE_LOST");
    if (!Number.isSafeInteger(scope?.fence) || scope.fence < 0)
      throw new ExportPublicationError("EXPORT_LEASE_LOST");
  }

  private assertSameJob(
    scope: ExportJobScope,
    context: ExportPublicationContext,
  ): void {
    if (
      context.workspaceId !== scope.workspaceId ||
      context.jobId !== scope.jobId ||
      context.fence !== scope.fence
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    if (context.sourceWorkspaceId !== scope.workspaceId)
      throw new ExportPublicationError("EXPORT_INTEGRITY");
  }

  private assertWriter(writer: ExportWriterReceipt): void {
    this.uuid(writer?.writerId, "EXPORT_IO_FAILED");
    this.uuid(writer?.objectId, "EXPORT_IO_FAILED");
    this.uuid(writer?.originId, "EXPORT_IO_FAILED");
    if (typeof writer?.objectKey !== "string" || writer.objectKey.length > 512)
      throw new ExportPublicationError("EXPORT_IO_FAILED");
  }

  private uuid(value: string, code: ExportFailureCode): string {
    if (typeof value !== "string" || !UUID_RE.test(value))
      throw new ExportPublicationError(code);
    return value;
  }

  private hash(value: string): string {
    if (typeof value !== "string" || !HASH_RE.test(value))
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    return value;
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw new ExportPublicationError("EXPORT_CANCELLED");
  }

  private user(value: string): string {
    if (typeof value !== "string" || value.length < 1 || value.length > 256)
      throw new ExportPublicationError("EXPORT_LEASE_LOST");
    return value;
  }
}

function parseReceipt(value: unknown): ExportSnapshotReceipt {
  const row = record(value);
  if (
    !Array.isArray(row.entities) ||
    row.entities.length !== ENTITY_NAMES.length
  )
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  const entities: ExportReceiptEntity[] = [];
  for (let index = 0; index < ENTITY_NAMES.length; index += 1) {
    const item = record(row.entities[index]);
    const name = text(item, "name");
    if (name !== ENTITY_NAMES[index])
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    const count = integer(item.count);
    const scanned = integer(item.scanned);
    if (scanned < count) throw new ExportPublicationError("EXPORT_INTEGRITY");
    entities.push({
      name,
      count,
      scanned,
      bytes: canonicalDecimal(text(item, "bytes")),
      sha256: hashText(text(item, "sha256")),
    });
  }
  const totalRows = integer(row.total_rows);
  const scannedRows = integer(row.scanned_rows);
  const totalLineBytes = canonicalDecimal(text(row, "total_line_bytes"));
  const totalUniqueFileBytes = canonicalDecimal(
    text(row, "total_unique_file_bytes"),
  );
  const manifestAllowanceBytes = canonicalDecimal(
    text(row, "manifest_allowance_bytes"),
  );
  const totalArchiveBudgetBytes = canonicalDecimal(
    text(row, "total_archive_budget_bytes"),
  );
  if (manifestAllowanceBytes !== "67108864")
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  return {
    entities,
    totalRows,
    scannedRows,
    totalLineBytes,
    totalUniqueFileBytes,
    manifestAllowanceBytes,
    totalArchiveBudgetBytes,
  };
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  return value as Record<string, unknown>;
}

function text(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== "string")
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  return value;
}

function integer(value: unknown): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && DECIMAL_RE.test(value)
        ? Number(value)
        : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0)
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  return parsed;
}

function canonicalDecimal(value: string): string {
  return decimal(value, BYTE_CEILING).toString();
}

function microTimestamp(value: string): string {
  if (
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/.test(
      value,
    )
  )
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  return value;
}

function decimal(value: string, max: bigint): bigint {
  if (!DECIMAL_RE.test(value) || value.length > 20)
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  const parsed = BigInt(value);
  if (parsed < 0n || parsed > max)
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  return parsed;
}

function hashText(value: string): string {
  if (!HASH_RE.test(value))
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  return value;
}

function cursor(value: string): string {
  if (!DECIMAL_RE.test(value) || value.length > 20)
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  return value;
}

const VERIFIED_KEYS = [
  "bytes",
  "fence",
  "hash",
  "object_id",
  "origin_id",
  "writer_id",
] as const;

function parseVerified(
  value: unknown,
  cap: bigint,
  fence: number,
): ExportVerifiedReceipt | null {
  if (value === null) return null;
  const row = record(value);
  const keys = Object.keys(row);
  if (keys.length !== VERIFIED_KEYS.length)
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  for (const key of VERIFIED_KEYS) {
    if (!Object.hasOwn(row, key))
      throw new ExportPublicationError("EXPORT_INTEGRITY");
  }
  const bytes = decimal(text(row, "bytes"), cap);
  const admitted = integer(row.fence);
  if (bytes < 1n || admitted > fence)
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  return {
    objectId: uuidText(text(row, "object_id")),
    writerId: uuidText(text(row, "writer_id")),
    originId: uuidText(text(row, "origin_id")),
    hash: hashText(text(row, "hash")),
    bytes,
    fence: admitted,
  };
}

function uuidText(value: string): string {
  if (!UUID_RE.test(value))
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  return value;
}

function instant(value: unknown): string {
  if (typeof value !== "string" || value.length < 20 || value.length > 40)
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  let parsed: Temporal.Instant;
  try {
    parsed = Temporal.Instant.from(value);
  } catch {
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  }
  let iso: string;
  try {
    iso = parsed.toString({ smallestUnit: "microseconds" });
  } catch {
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  }
  if (
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/.test(
      iso,
    )
  )
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  const year = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7));
  const day = Number(iso.slice(8, 10));
  const hour = Number(iso.slice(11, 13));
  const minute = Number(iso.slice(14, 16));
  const second = Number(iso.slice(17, 19));
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  )
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  try {
    if (Temporal.Instant.from(iso).epochNanoseconds !== parsed.epochNanoseconds)
      throw new ExportPublicationError("EXPORT_INTEGRITY");
  } catch (error) {
    if (error instanceof ExportPublicationError) throw error;
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  }
  return iso;
}

function uuidArray(value: unknown): readonly string[] {
  if (!Array.isArray(value))
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  const seen = new Set<string>();
  const out: string[] = [];
  let bytes = 2;
  for (const item of value) {
    if (typeof item !== "string" || !UUID_RE.test(item) || seen.has(item))
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    seen.add(item);
    out.push(item);
    bytes += item.length + 3;
    if (bytes > 64 * 1024 * 1024)
      throw new ExportPublicationError("EXPORT_INTEGRITY");
  }
  return out;
}

function boundedText(value: string, max: number): string {
  if (value.length < 1 || value.length > max || value.includes("\0"))
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  return value;
}

function storageKey(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_./-]{0,511}$/.test(value))
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  if (
    value
      .split("/")
      .some((part) => part.length === 0 || part === "." || part === "..")
  )
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  return value;
}

function sqlState(error: unknown): string {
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
