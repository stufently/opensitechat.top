import { createHash } from "node:crypto";
import {
  CORE_ENTITY_NAMES,
  CoreRowError,
  projectCoreRow,
  type CoreEntityName,
  type CoreExportContext,
} from "./entities/core.js";
import {
  HISTORY_ENTITY_NAMES,
  type HistoryEntityName,
  type HistoryExportContext,
  type HistoryOmitReason,
} from "./entities/history.js";
import {
  knowledgeMetricsDrops,
  type KnowledgeDerivedDrop,
  type KnowledgeMetricsEntityName,
} from "./entities/knowledge-metrics.js";
import {
  ExportHistoryError,
  projectHistoryExportSource,
  assertHistoryCursor,
  type HistoryExportSourceRow,
} from "./export-history-projection.js";
import {
  KnowledgeExportError,
  parseKnowledgeExportCursor,
  projectKnowledgeExport,
  type KnowledgeExportSource,
} from "./export-knowledge-projection.js";
import {
  DROPPED_METADATA,
  ENTITY_NAMES,
  PRODUCTION_LIMITS,
  type DroppedMetadata,
  type EntityName,
} from "./protocol/archive-types.js";

/** Fixed reader page. SQL uses the same bound. Callers cannot raise it. */
export const EXPORT_PAGE_SIZE = 200;

/**
 * `claim_portability_job` leases the row for 15 seconds. This reader takes
 * `FOR SHARE`, so the heartbeat update cannot run during capture. The capture
 * must commit inside 10 seconds and leave 5 seconds of headroom.
 */
export const EXPORT_JOB_LEASE_MS = 15_000;
export const EXPORT_CAPTURE_DEADLINE_MS = 10_000;

/** Counted inside the 10 GiB archive budget before any entity line is staged. */
export const EXPORT_MANIFEST_ALLOWANCE = PRODUCTION_LIMITS.maxManifestBytes;

export const EXPORT_ARCHIVE_BUDGET = PRODUCTION_LIMITS.maxExpandedBytes;

export type ExportFamily = "core" | "history" | "knowledge";

const CORE_LIST = new Set<string>(CORE_ENTITY_NAMES);
const HISTORY_LIST = new Set<string>(HISTORY_ENTITY_NAMES);

export function exportEntityFamily(entity: EntityName): ExportFamily {
  if (CORE_LIST.has(entity)) return "core";
  if (HISTORY_LIST.has(entity)) return "history";
  return "knowledge";
}

const CORE_SET = new Set<string>(CORE_ENTITY_NAMES);
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const DECIMAL_RE = /^(0|[1-9][0-9]{0,19})$/;

const encoder = new TextEncoder();

export class ExportSnapshotError extends Error {
  readonly code: string;
  constructor(code: string, options?: { cause?: unknown }) {
    super(code, options);
    this.name = "ExportSnapshotError";
    this.code = code;
  }
}

/** Opaque handle for the single open repeatable-read transaction. */
export type ExportTransaction = object;

export interface RepeatableReadRunner {
  run<T>(work: (tx: ExportTransaction) => Promise<T>): Promise<T>;
}

/**
 * Safe input for `projectCoreRow`, plus the attachment object key.
 * `readyKey` is for a later read outside this transaction. It is not an archive field.
 */
export interface ExportSourceRow {
  readonly sourceId: string;
  readonly sourceScope: string;
  readonly createdAt: string;
  readonly sequence: string;
  readonly payload: Record<string, unknown>;
  readonly engagement: unknown;
  readonly readyKey: string | null;
  readonly fileBytes: bigint;
  readonly hasMore: boolean;
}

export interface KnowledgeExportHit extends KnowledgeExportSource {
  readonly sequence: string | null;
  readonly hasMore: boolean;
}

export type ExportReadHit =
  | { readonly family: "core"; readonly row: ExportSourceRow }
  | { readonly family: "history"; readonly row: HistoryExportSourceRow }
  | { readonly family: "knowledge"; readonly row: KnowledgeExportHit };

export interface ExportReadRequest {
  readonly jobId: string;
  readonly fence: number;
  readonly entity: EntityName;
  readonly family: ExportFamily;
  readonly cursor: string | null;
  readonly statementTimeoutMs: number;
}

export interface CoreExportReader {
  readPage(
    tx: ExportTransaction,
    input: ExportReadRequest,
  ): Promise<readonly ExportReadHit[]>;
}

export interface StagedExportRow {
  readonly entity: EntityName;
  readonly ordinal: number;
  readonly sourceId: string;
  readonly sourceScope: string;
  readonly createdAt: string | null;
  readonly sequence: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly sha256: string;
  readonly bytes: number;
  /** Original attachment object key. Not a portability_objects row and not archive JSON. */
  readonly sourceObjectKey: string | null;
}

export interface ExportRowStager {
  stage(tx: ExportTransaction, row: StagedExportRow): Promise<void>;
}

/** Closed registry. Every archive entity has exactly one family. There is no null handler. */
export const EXPORT_ENTITY_FAMILIES: {
  readonly [E in EntityName]: ExportFamily;
} = {
  workspace: "core",
  sites: "core",
  site_origins: "core",
  visitors: "core",
  contacts: "core",
  conversations: "core",
  messages: "core",
  conversation_events: "history",
  attachments: "core",
  historical_actors: "history",
  invitation_intents: "history",
  tags: "history",
  conversation_tags: "history",
  canned_replies: "history",
  knowledge_sources: "knowledge",
  knowledge_source_versions: "knowledge",
  knowledge_chunks: "knowledge",
  business_schedules: "knowledge",
  service_cycles: "knowledge",
  csat_ratings: "knowledge",
  ai_confirmed_resolutions: "knowledge",
  audit_events: "history",
};

export interface ExportSnapshotLimits {
  readonly statementTimeoutMs: number;
  readonly jobTimeoutMs: number;
  readonly maxRows: number;
  /** Expanded archive ceiling, including `EXPORT_MANIFEST_ALLOWANCE`. Cannot exceed 10 GiB. */
  readonly maxArchiveBytes: bigint;
  /**
   * ZIP entry ceiling. Default is 100000. A test may only set a lower value.
   * This bounds file objects, not NDJSON rows. Manifest and entity entries are reserved first.
   */
  readonly maxZipEntries?: number;
  /**
   * UTF-8 budget for the manifest `source_ids` object. Default is the 64 MiB
   * manifest allowance. A test may only set a lower value.
   */
  readonly maxSourceIdBytes?: number;
}

/** Sampled by the owner outside the snapshot transaction. Not a journal read and not archive authority. */
export interface UntrustedJournalClaim {
  readonly cursor: string;
  readonly digest: string;
  readonly sampledOutsideTransaction: true;
}

/** Operator config. Distinct from the journal claim. Staging does not trust either as row content. */
export interface TrustedOperatorConfig {
  readonly originId: string;
  readonly ledgerId: string;
  /** Recorded for a later publish check. This capture does not publish. */
  readonly privacyEpoch: string;
}

export interface CaptureExportInput {
  readonly jobId: string;
  readonly fence: number;
  readonly workspaceId: string;
  readonly siteIds: readonly string[];
  readonly entities: readonly EntityName[];
  readonly limits: ExportSnapshotLimits;
  readonly journalClaim: UntrustedJournalClaim;
  readonly operator: TrustedOperatorConfig;
  /** Checked between pages and rows. Abort rolls the capture transaction back. */
  readonly signal?: AbortSignal;
}

export interface SnapshotEntityReceipt {
  readonly name: EntityName;
  readonly count: number;
  readonly scanned: number;
  readonly bytes: string;
  readonly sha256: string;
}

export interface SnapshotOmission {
  readonly reason: HistoryOmitReason;
  readonly warning: string;
  readonly count: number;
  readonly manifest: DroppedMetadata | null;
}

export interface SnapshotFieldOmission {
  readonly token: KnowledgeDerivedDrop;
  readonly count: number;
}

export interface SnapshotReceipt {
  readonly jobId: string;
  readonly fence: number;
  readonly workspaceId: string;
  readonly siteIds: readonly string[];
  readonly entities: readonly SnapshotEntityReceipt[];
  readonly totalRows: number;
  readonly scannedRows: number;
  readonly totalBytes: string;
  readonly manifestAllowance: string;
  readonly omissions: readonly SnapshotOmission[];
  readonly fieldOmissions: readonly SnapshotFieldOmission[];
  readonly droppedMetadata: readonly DroppedMetadata[];
  readonly journalClaim: UntrustedJournalClaim;
  readonly operator: TrustedOperatorConfig;
  readonly singleTransaction: true;
}

export interface ExportSnapshotPorts {
  readonly runner: RepeatableReadRunner;
  readonly reader: CoreExportReader;
  readonly stager: ExportRowStager;
}

function fail(code: string, cause?: unknown): never {
  throw new ExportSnapshotError(
    code,
    cause === undefined ? undefined : { cause },
  );
}

function uuid(value: string, code: string): string {
  if (!UUID_RE.test(value)) fail(code);
  return value;
}

function decimal(value: string, code: string): string {
  if (
    !DECIMAL_RE.test(value) ||
    value.length > PRODUCTION_LIMITS.maxCursorDigits
  )
    fail(code);
  return value;
}

function digest(value: string): string {
  if (!DIGEST_RE.test(value)) fail("export_provenance");
  return value;
}

function positiveInt(value: number, code: string): number {
  if (!Number.isSafeInteger(value) || value < 1) fail(code);
  return value;
}

function checkLimits(limits: ExportSnapshotLimits): {
  zipEntries: number;
  sourceIdBytes: number;
} {
  positiveInt(limits.statementTimeoutMs, "export_limit");
  positiveInt(limits.jobTimeoutMs, "export_limit");
  if (limits.jobTimeoutMs > EXPORT_CAPTURE_DEADLINE_MS) fail("export_limit");
  if (limits.statementTimeoutMs > limits.jobTimeoutMs) fail("export_limit");
  positiveInt(limits.maxRows, "export_limit");
  if (
    typeof limits.maxArchiveBytes !== "bigint" ||
    limits.maxArchiveBytes <= EXPORT_MANIFEST_ALLOWANCE
  )
    fail("export_limit");
  if (limits.maxArchiveBytes > EXPORT_ARCHIVE_BUDGET) fail("export_limit");
  const zipEntries = limits.maxZipEntries ?? PRODUCTION_LIMITS.maxEntries;
  if (
    !Number.isSafeInteger(zipEntries) ||
    zipEntries < 1 ||
    zipEntries > PRODUCTION_LIMITS.maxEntries
  )
    fail("export_limit");
  const sourceIdBytes =
    limits.maxSourceIdBytes ?? Number(EXPORT_MANIFEST_ALLOWANCE);
  if (
    !Number.isSafeInteger(sourceIdBytes) ||
    sourceIdBytes < 2 ||
    sourceIdBytes > Number(EXPORT_MANIFEST_ALLOWANCE)
  )
    fail("export_limit");
  return { zipEntries, sourceIdBytes };
}

const READY_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,500}$/;

function validReadyKey(key: string): boolean {
  if (!READY_KEY_RE.test(key)) return false;
  return key
    .split("/")
    .every((part) => part.length > 0 && part !== "." && part !== "..");
}

/** UTF-8 size of a manifest `source_ids` object after appending one id to `entity`. */
export function sourceIdObjectBytes(
  state: {
    readonly bytes: number;
    readonly entities: number;
    readonly idsInEntity: number;
  },
  entity: string,
  id: string,
): number {
  const idBytes = encoder.encode(JSON.stringify(id)).byteLength;
  const entityKey = encoder.encode(JSON.stringify(entity)).byteLength;
  if (state.idsInEntity === 0 && state.entities === 0) {
    return 1 + entityKey + 2 + idBytes + 2;
  }
  if (state.idsInEntity === 0) {
    return state.bytes - 1 + 1 + entityKey + 2 + idBytes + 2;
  }
  return state.bytes - 2 + 1 + idBytes + 2;
}

function checkScope(input: CaptureExportInput): void {
  uuid(input.jobId, "export_job");
  if (!Number.isSafeInteger(input.fence) || input.fence < 0) fail("export_job");
  uuid(input.workspaceId, "export_scope");
  if (!Array.isArray(input.siteIds)) fail("export_scope");
  const seen = new Set<string>();
  for (const id of input.siteIds) {
    const parsed = uuid(id, "export_scope");
    if (seen.has(parsed)) fail("export_scope");
    seen.add(parsed);
  }
  if (input.entities.length === 0) fail("export_entity_unsupported");
  const entities = new Set<string>();
  for (const entity of input.entities) {
    if (!(ENTITY_NAMES as readonly string[]).includes(entity))
      fail("export_entity_unsupported");
    if (entities.has(entity)) fail("export_entity_unsupported");
    entities.add(entity);
    if (EXPORT_ENTITY_FAMILIES[entity] === undefined)
      fail("export_entity_unsupported");
    if (entity !== "workspace" && input.siteIds.length === 0)
      fail("export_scope");
  }
}

function checkProvenance(input: CaptureExportInput): void {
  if (input.journalClaim.sampledOutsideTransaction !== true)
    fail("export_provenance");
  decimal(input.journalClaim.cursor, "export_provenance");
  digest(input.journalClaim.digest);
  uuid(input.operator.originId, "export_provenance");
  uuid(input.operator.ledgerId, "export_provenance");
  decimal(input.operator.privacyEpoch, "export_provenance");
}

function isPlain(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function freezeValue(value: unknown): void {
  if (isPlain(value)) {
    for (const item of Object.values(value)) freezeValue(item);
    Object.freeze(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) freezeValue(item);
    Object.freeze(value);
  }
}

export function canonicalJsonValue(value: unknown): unknown {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("export_json");
    return value;
  }
  if (typeof value === "bigint") fail("export_json");
  if (typeof value !== "object") fail("export_json");
  if (Array.isArray(value))
    return value.map((item) => canonicalJsonValue(item));
  if (!isPlain(value)) fail("export_json");
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort())
    out[key] = canonicalJsonValue(value[key]);
  return out;
}

/** One NDJSON line. Object keys are sorted at every depth. Arrays keep their order. */
export function canonicalNdjsonLine(value: unknown): Uint8Array {
  const text = JSON.stringify(canonicalJsonValue(value));
  if (typeof text !== "string" || text.length === 0) fail("export_json");
  const line = encoder.encode(`${text}\n`);
  if (line.byteLength > PRODUCTION_LIMITS.maxNdjsonLineBytes)
    fail("export_line");
  return line;
}

function assertPageCursor(entity: EntityName, cursor: string | null): void {
  const family = EXPORT_ENTITY_FAMILIES[entity];
  try {
    if (family === "core") {
      if (cursor !== null && !UUID_RE.test(cursor)) fail("export_page");
      return;
    }
    if (family === "history") {
      assertHistoryCursor(entity as HistoryEntityName, cursor);
      return;
    }
    parseKnowledgeExportCursor(entity, cursor);
  } catch (error) {
    if (error instanceof ExportSnapshotError) throw error;
    if (
      error instanceof ExportHistoryError ||
      error instanceof KnowledgeExportError
    ) {
      fail("export_page", error);
    }
    throw error;
  }
}

function monotonicSourceId(id: string, floor: string | null): void {
  if (
    typeof id !== "string" ||
    id.length < 1 ||
    id.length > 512 ||
    id.includes("\0")
  ) {
    fail("export_row");
  }
  if (floor !== null && id <= floor) fail("export_page");
}

type KeptRow = {
  readonly kind: "row";
  readonly sourceId: string;
  readonly sourceScope: string;
  readonly createdAt: string | null;
  readonly sequence: string | null;
  readonly payload: Record<string, unknown>;
  readonly sourceObjectKey: string | null;
  readonly fileBytes: bigint;
  readonly fieldDrops: readonly KnowledgeDerivedDrop[];
};

type OmittedRow = {
  readonly kind: "omission";
  readonly reason: HistoryOmitReason;
  readonly warning: string;
  readonly manifest: DroppedMetadata | null;
};

function mapProjectionError(error: unknown): never {
  if (error instanceof CoreRowError) {
    if (error.code === "core_scope") fail("export_scope", error);
    if (error.code === "core_refused") fail("export_refused", error);
    fail("export_row", error);
  }
  if (error instanceof ExportHistoryError) {
    if (error.code === "history_scope") fail("export_scope", error);
    fail("export_row", error);
  }
  if (error instanceof KnowledgeExportError) {
    if (error.code === "knowledge_scope") fail("export_scope", error);
    fail("export_row", error);
  }
  throw error;
}

function projectHit(
  entity: EntityName,
  family: ExportFamily,
  hit: ExportReadHit,
  scope: CoreExportContext & HistoryExportContext,
  siteSet: ReadonlySet<string>,
): KeptRow | OmittedRow {
  if (hit.family !== family) fail("export_family");
  if (family === "core") {
    if (hit.family !== "core") fail("export_family");
    const source = hit.row;
    if (!UUID_RE.test(source.sourceId) || source.sourceId !== source.payload.id)
      fail("export_row");
    if (entity === "workspace") {
      if (source.sourceScope !== scope.workspaceId) fail("export_scope");
    } else if (!siteSet.has(source.sourceScope)) fail("export_scope");
    if (entity === "attachments") {
      if (source.readyKey === null || !validReadyKey(source.readyKey))
        fail("export_row");
      if (typeof source.fileBytes !== "bigint" || source.fileBytes < 0n)
        fail("export_row");
    } else if (source.readyKey !== null || source.fileBytes !== 0n)
      fail("export_row");
    let projected: Record<string, unknown>;
    try {
      const context: CoreExportContext =
        entity === "sites"
          ? { ...scope, siteEngagement: source.engagement ?? null }
          : scope;
      projected = projectCoreRow(
        entity as CoreEntityName,
        source.payload,
        context,
      ) as unknown as Record<string, unknown>;
    } catch (error) {
      mapProjectionError(error);
    }
    if (!isPlain(projected) || Object.hasOwn(projected, "ready_key"))
      fail("export_row");
    if (
      projected.id !== source.sourceId ||
      projected.created_at !== source.createdAt
    )
      fail("export_row");
    if (entity === "workspace") {
      if (projected.id !== scope.workspaceId) fail("export_scope");
    } else if (projected.workspace_id !== scope.workspaceId)
      fail("export_scope");
    else if (entity === "sites") {
      if (projected.id !== source.sourceScope) fail("export_scope");
    } else if (projected.site_id !== source.sourceScope) fail("export_scope");
    if (entity === "messages" && projected.seq !== source.sequence)
      fail("export_row");
    if (entity === "conversations" && projected.next_seq !== source.sequence)
      fail("export_row");
    if (typeof source.sequence !== "string") fail("export_row");
    return {
      kind: "row",
      sourceId: source.sourceId,
      sourceScope: source.sourceScope,
      createdAt: source.createdAt,
      sequence: source.sequence,
      payload: projected,
      sourceObjectKey: entity === "attachments" ? source.readyKey : null,
      fileBytes: entity === "attachments" ? source.fileBytes : 0n,
      fieldDrops: [],
    };
  }
  if (family === "history") {
    if (hit.family !== "history") fail("export_family");
    const source = hit.row;
    if (
      source.sourceScope !== scope.workspaceId &&
      !siteSet.has(source.sourceScope)
    )
      fail("export_scope");
    let projected: ReturnType<typeof projectHistoryExportSource>;
    try {
      projected = projectHistoryExportSource(
        entity as HistoryEntityName,
        source,
        scope,
      );
    } catch (error) {
      mapProjectionError(error);
    }
    if (projected.kind === "omission") {
      return {
        kind: "omission",
        reason: projected.omission.reason,
        warning: projected.omission.warning,
        manifest: projected.omission.manifest,
      };
    }
    return {
      kind: "row",
      sourceId: projected.sourceId,
      sourceScope: projected.sourceScope,
      createdAt: projected.createdAt,
      sequence: projected.sequence,
      payload: projected.payload as unknown as Record<string, unknown>,
      sourceObjectKey: null,
      fileBytes: 0n,
      fieldDrops: [],
    };
  }
  if (hit.family !== "knowledge") fail("export_family");
  const source = hit.row;
  // Knowledge pages and source binders use the fixed header sequence 0.
  // Null and any other value, including a positive cursor, are not that header.
  if (source.sequence !== "0") fail("export_row");
  if (!siteSet.has(source.sourceScope)) fail("export_scope");
  let projected: Record<string, unknown>;
  try {
    projected = projectKnowledgeExport(
      entity as KnowledgeMetricsEntityName,
      source,
      scope,
    ) as unknown as Record<string, unknown>;
  } catch (error) {
    mapProjectionError(error);
  }
  if (!isPlain(projected)) fail("export_row");
  const drops = knowledgeMetricsDrops(
    entity as KnowledgeMetricsEntityName,
    source.payload,
  );
  return {
    kind: "row",
    sourceId: source.sourceId,
    sourceScope: source.sourceScope,
    createdAt: source.createdAt,
    sequence: source.sequence,
    payload: projected,
    sourceObjectKey: null,
    fileBytes: 0n,
    fieldDrops: drops,
  };
}

/**
 * Copies one repeatable-read snapshot into the stager.
 * The runner must be the only transaction. Pages stay inside `run`.
 * File bytes and ZIP happen after commit, outside this function.
 */
export async function captureExportSnapshot(
  ports: ExportSnapshotPorts,
  input: CaptureExportInput,
  clock: { now(): number } = Date,
): Promise<SnapshotReceipt> {
  const bounds = checkLimits(input.limits);
  checkScope(input);
  checkProvenance(input);
  const order = ENTITY_NAMES.filter((name) => input.entities.includes(name));
  const reservedEntries = 1 + order.length;
  if (reservedEntries > bounds.zipEntries) fail("export_entry_limit");
  const fileEntryCap = bounds.zipEntries - reservedEntries;
  return ports.runner.run(async (tx) => {
    const started = clock.now();
    const ensureOpen = (): void => {
      if (input.signal?.aborted) fail("export_aborted");
      if (clock.now() - started >= input.limits.jobTimeoutMs)
        fail("export_job_limit");
    };
    let totalRows = 0;
    let scannedRows = 0;
    let totalBytes = EXPORT_MANIFEST_ALLOWANCE;
    const seenFiles = new Map<string, bigint>();
    const entities: SnapshotEntityReceipt[] = [];
    const scope: CoreExportContext & HistoryExportContext = {
      workspaceId: input.workspaceId,
      selectedSiteIds: input.siteIds,
    };
    const siteSet = new Set(input.siteIds);
    let sourceIds = { bytes: 2, entities: 0, idsInEntity: 0 };
    const omissionCounts = new Map<
      HistoryOmitReason,
      { warning: string; manifest: DroppedMetadata | null; count: number }
    >();
    const fieldCounts = new Map<KnowledgeDerivedDrop, number>();
    for (const entity of order) {
      const family = EXPORT_ENTITY_FAMILIES[entity];
      const hash = createHash("sha256");
      let count = 0;
      let scanned = 0;
      let entityBytes = 0;
      let cursor: string | null = null;
      let previousId: string | null = null;
      sourceIds = {
        bytes: sourceIds.bytes,
        entities: sourceIds.entities,
        idsInEntity: 0,
      };
      for (;;) {
        ensureOpen();
        assertPageCursor(entity, cursor);
        const page = await ports.reader.readPage(tx, {
          jobId: input.jobId,
          fence: input.fence,
          entity,
          family,
          cursor,
          statementTimeoutMs: input.limits.statementTimeoutMs,
        });
        ensureOpen();
        if (page.length === 0) break;
        if (page.length > EXPORT_PAGE_SIZE) fail("export_page");
        const hasMore = page[0]?.row.hasMore;
        if (page.some((hit) => hit.row.hasMore !== hasMore))
          fail("export_page");
        if (hasMore && page.length !== EXPORT_PAGE_SIZE) fail("export_page");
        let floor = previousId ?? cursor;
        for (const hit of page) {
          if (hit.family !== family) fail("export_family");
          monotonicSourceId(hit.row.sourceId, floor);
          floor = hit.row.sourceId;
        }
        for (const hit of page) {
          ensureOpen();
          previousId = hit.row.sourceId;
          scanned += 1;
          scannedRows += 1;
          if (scannedRows > input.limits.maxRows) fail("export_row_limit");
          const kept = projectHit(entity, family, hit, scope, siteSet);
          if (kept.kind === "omission") {
            const prior = omissionCounts.get(kept.reason);
            omissionCounts.set(kept.reason, {
              warning: kept.warning,
              manifest: kept.manifest,
              count: (prior?.count ?? 0) + 1,
            });
            continue;
          }
          for (const token of kept.fieldDrops) {
            fieldCounts.set(token, (fieldCounts.get(token) ?? 0) + 1);
          }
          const listed = sourceIdObjectBytes(sourceIds, entity, kept.sourceId);
          if (listed > bounds.sourceIdBytes) fail("export_manifest_limit");
          const line = canonicalNdjsonLine(kept.payload);
          let fileBytes = 0n;
          if (kept.sourceObjectKey !== null) {
            const declared = kept.fileBytes;
            if (declared < 0n) fail("export_row");
            const fileHash = kept.payload.sha256;
            if (typeof fileHash !== "string") fail("export_row");
            const prior = seenFiles.get(fileHash);
            if (prior === undefined) {
              if (seenFiles.size >= fileEntryCap) fail("export_entry_limit");
              fileBytes = declared;
              seenFiles.set(fileHash, declared);
            } else if (prior !== declared) fail("export_row");
          }
          const nextBytes = totalBytes + BigInt(line.byteLength) + fileBytes;
          if (nextBytes > input.limits.maxArchiveBytes)
            fail("export_byte_limit");
          hash.update(line);
          freezeValue(kept.payload);
          const staged: StagedExportRow = Object.freeze({
            entity,
            ordinal: count,
            sourceId: kept.sourceId,
            sourceScope: kept.sourceScope,
            createdAt: kept.createdAt,
            sequence: kept.sequence,
            payload: kept.payload,
            sha256: createHash("sha256").update(line).digest("hex"),
            bytes: line.byteLength,
            sourceObjectKey: kept.sourceObjectKey,
          });
          await ports.stager.stage(tx, staged);
          ensureOpen();
          sourceIds = {
            bytes: listed,
            entities:
              sourceIds.idsInEntity === 0
                ? sourceIds.entities + 1
                : sourceIds.entities,
            idsInEntity: sourceIds.idsInEntity + 1,
          };
          totalRows += 1;
          totalBytes = nextBytes;
          entityBytes += line.byteLength;
          count += 1;
        }
        if (!hasMore) break;
        if (previousId === null || previousId === cursor) fail("export_page");
        cursor = previousId;
      }
      entities.push({
        name: entity,
        count,
        scanned,
        bytes: String(entityBytes),
        sha256: hash.digest("hex"),
      });
    }
    const dropped = DROPPED_METADATA.filter((token) =>
      [...omissionCounts.values()].some((item) => item.manifest === token),
    );
    const omissions = [...omissionCounts.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([reason, item]) =>
        Object.freeze({
          reason,
          warning: item.warning,
          count: item.count,
          manifest: item.manifest,
        }),
      );
    const fieldOmissions = [...fieldCounts.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([token, count]) => Object.freeze({ token, count }));
    ensureOpen();
    return Object.freeze({
      jobId: input.jobId,
      fence: input.fence,
      workspaceId: input.workspaceId,
      siteIds: Object.freeze([...input.siteIds]),
      entities: Object.freeze(entities),
      totalRows,
      scannedRows,
      totalBytes: totalBytes.toString(),
      manifestAllowance: EXPORT_MANIFEST_ALLOWANCE.toString(),
      omissions: Object.freeze(omissions),
      fieldOmissions: Object.freeze(fieldOmissions),
      droppedMetadata: Object.freeze(dropped),
      journalClaim: input.journalClaim,
      operator: input.operator,
      singleTransaction: true as const,
    });
  });
}
