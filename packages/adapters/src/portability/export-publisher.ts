import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import {
  ExportSnapshotError,
  canonicalJsonValue,
  canonicalNdjsonLine,
  exportEntityFamily,
} from "../../../domain/src/portability/export-snapshot.js";
import {
  ArchiveFormatError,
  COMPOSITE_ENTITY_NAMES,
  DROPPED_METADATA,
  ENTITY_NAMES,
  PRODUCTION_LIMITS,
  type EntityName,
  type ManifestV1,
  type PlannedEntry,
} from "../../../domain/src/portability/protocol/archive-types.js";
import { validateManifest } from "../../../domain/src/portability/protocol/manifest.js";
import { openArchive, writeArchive, type WriteArchiveHandle } from "./zip.js";
import type { CompositeStoragePort } from "../storage/portability-spool.js";
import {
  ExportPublicationError,
  type ExportFailureCode,
  type ExportPublicationContext,
  type ExportReceiptEntity,
  type ExportWriterReceipt,
  type PortabilityExportStore,
  type StagedExportPageRow,
} from "./export-store.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const APP_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;
const MEDIA_RE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
const COMPOSITE = new Set<string>(COMPOSITE_ENTITY_NAMES);
const EMPTY_SHA =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const PAGE_LIMIT = 200;
const MICRO_TS =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const WORKSPACE_SCOPE = new Set<EntityName>([
  "workspace",
  "historical_actors",
  "invitation_intents",
  "tags",
  "audit_events",
]);

export interface ExportPublisherOptions {
  readonly originId: string;
  readonly appVersion: string;
  readonly heartbeatIntervalMs?: number;
  readonly stopTimeoutMs?: number;
  readonly assertTransferGate?: (scope: {
    workspaceId: string;
    jobId: string;
    gateId: string;
  }) => Promise<void>;
}

export interface PublishCapturedCommand {
  readonly workspaceId: string;
  readonly jobId: string;
  readonly fence: number;
}

export interface PublishCapturedResult {
  readonly jobId: string;
  readonly sha256: string;
  readonly bytes: bigint;
}

interface FilePlan {
  readonly bytes: bigint;
  readonly mime: string;
  readonly sourceObjectKeys: string[];
}

interface ScanPlan {
  readonly manifest: ManifestV1;
  readonly files: ReadonlyMap<string, FilePlan>;
}

interface LiveOperation {
  readonly controller: AbortController;
  done: Promise<unknown>;
  scope?: PublishCapturedCommand;
  writer?: ExportWriterReceipt;
  ioSettled: boolean;
  quiet: boolean;
  fault: ExportFailureCode | null;
}

export class ExportStopPendingError extends Error {
  readonly code = "EXPORT_STOP_PENDING";
  constructor() {
    super("EXPORT_STOP_PENDING");
    this.name = "ExportStopPendingError";
  }
}

/**
 * Publishes one already captured export. Admission and capture stay outside.
 * Writer origin is the publisher origin. Manifest source origin comes from SQL pins.
 */
export class PortabilityExportPublisher {
  private readonly originId: string;
  private readonly appVersion: string;
  private readonly heartbeatIntervalMs: number;
  private readonly stopTimeoutMs: number;
  private readonly assertTransferGate?: (scope: {
    workspaceId: string;
    jobId: string;
    gateId: string;
  }) => Promise<void>;
  private readonly operations = new Set<LiveOperation>();
  private readonly background = new Set<Promise<void>>();
  private stopping = false;

  constructor(
    private readonly storage: CompositeStoragePort,
    private readonly store: PortabilityExportStore,
    options: ExportPublisherOptions,
  ) {
    if (!UUID_RE.test(options?.originId ?? ""))
      throw new ExportPublicationError("EXPORT_IO_FAILED");
    if (!APP_VERSION_RE.test(options.appVersion ?? ""))
      throw new ExportPublicationError("EXPORT_IO_FAILED");
    this.originId = options.originId;
    this.appVersion = options.appVersion;
    this.heartbeatIntervalMs = finiteMs(options.heartbeatIntervalMs, 5_000);
    this.stopTimeoutMs = finiteMs(options.stopTimeoutMs, 5_000);
    this.assertTransferGate = options.assertTransferGate;
  }

  publishCaptured(
    command: PublishCapturedCommand,
    options?: { signal?: AbortSignal },
  ): Promise<PublishCapturedResult> {
    if (this.stopping)
      return Promise.reject(new ExportPublicationError("EXPORT_CANCELLED"));
    if (options?.signal?.aborted)
      return Promise.reject(new ExportPublicationError("EXPORT_CANCELLED"));
    const controller = new AbortController();
    const operation: LiveOperation = {
      controller,
      done: Promise.resolve(),
      ioSettled: true,
      quiet: false,
      fault: null,
    };
    const parent = options?.signal;
    const onParent = (): void => {
      if (!controller.signal.aborted) controller.abort();
    };
    if (parent) {
      if (parent.aborted) controller.abort();
      else parent.addEventListener("abort", onParent, { once: true });
    }
    this.operations.add(operation);
    const done = this.run(operation, command, parent).finally(() => {
      parent?.removeEventListener("abort", onParent);
      this.operations.delete(operation);
    });
    operation.done = done;
    return done;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const operation of this.operations) {
      if (!operation.controller.signal.aborted) operation.controller.abort();
    }
    const started = Date.now();
    for (;;) {
      if (this.operations.size === 0 && this.background.size === 0) return;
      const remaining = this.stopTimeoutMs - (Date.now() - started);
      if (remaining <= 0) {
        for (const operation of this.operations) {
          if (operation.scope && operation.writer && !operation.ioSettled) {
            this.track(
              this.store.unknownWriter(operation.scope, operation.writer),
            );
          }
        }
        throw new ExportStopPendingError();
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), remaining);
      });
      const winner = await Promise.race([
        Promise.allSettled([
          ...[...this.operations].map((operation) => operation.done),
          ...this.background,
        ]).then(() => "drained" as const),
        timeout,
      ]);
      if (timer) clearTimeout(timer);
      if (winner === "timeout") continue;
    }
  }

  private async run(
    operation: LiveOperation,
    command: PublishCapturedCommand,
    parent: AbortSignal | undefined,
  ): Promise<PublishCapturedResult> {
    const signal = operation.controller.signal;
    let handle: WriteArchiveHandle | undefined;
    let reader: { close(): Promise<void> } | undefined;
    let put: Promise<void> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    operation.scope = command;
    try {
      if (signal.aborted || parent?.aborted || this.stopping)
        throw new ExportPublicationError("EXPORT_CANCELLED");
      const context = await this.store.context(command);
      if (context.sourceGateId !== null)
        await this.requireTransferGate(command, context.sourceGateId);
      heartbeat = this.startHeartbeat(operation, command);
      if (context.verified !== null) {
        const verified = context.verified;
        const objectKey = `portability-spool/${command.jobId}/${verified.objectId}`;
        const archivePath = await this.storage.spool.pathForRead(objectKey, {
          signal,
        });
        const info = await stat(archivePath);
        if (!info.isFile() || BigInt(info.size) !== verified.bytes)
          throw new ExportPublicationError("EXPORT_INTEGRITY");
        const opened = await openArchive({
          path: archivePath,
          expectedArchiveHash: verified.hash,
          signal,
        });
        reader = opened;
        this.assertRecoveredManifest(opened.manifest, context);
        await this.drainArchive(
          opened,
          opened.manifest,
          context.temporaryByteCap,
          signal,
        );
        await opened.close();
        reader = undefined;
        if (signal.aborted || parent?.aborted || this.stopping)
          throw new ExportPublicationError("EXPORT_CANCELLED");
        operation.quiet = true;
        if (heartbeat) clearInterval(heartbeat);
        heartbeat = undefined;
        const fresh = await this.store.context(command);
        const proof = fresh.verified;
        if (!this.samePublication(context, fresh) || proof === null)
          throw new ExportPublicationError("EXPORT_LEASE_LOST");
        if (signal.aborted || parent?.aborted || this.stopping)
          throw new ExportPublicationError("EXPORT_CANCELLED");
        if (fresh.sourceGateId !== null)
          await this.requireTransferGate(command, fresh.sourceGateId);
        await this.store.publishVerified(
          command,
          fresh,
          { sha256: proof.hash, bytes: proof.bytes },
          { signal },
        );
        return {
          jobId: command.jobId,
          sha256: proof.hash,
          bytes: proof.bytes,
        };
      }
      const plan = await this.scan(operation, command, context, signal);
      if (signal.aborted || parent?.aborted || this.stopping)
        throw new ExportPublicationError("EXPORT_CANCELLED");
      const writer = await this.store.beginWriter(command, this.originId);
      operation.writer = writer;
      operation.ioSettled = false;
      const manifest = { ...plan.manifest, archive_id: writer.objectId };
      handle = writeArchive({
        manifest,
        signal,
        openEntity: (name, entitySignal) =>
          this.replayEntity(
            operation,
            command,
            context,
            name,
            manifest,
            entitySignal,
          ),
        openFile: (sha256, fileSignal) =>
          this.replayFile(
            operation,
            command,
            context,
            plan.files,
            sha256,
            fileSignal,
          ),
      });
      const capped = capStream(handle.stream, context.temporaryByteCap, signal);
      const completionPromise = handle.completion;
      put = this.storage.putStream(
        writer.objectKey,
        capped,
        "application/zip",
        { signal },
      );
      let completion: Awaited<typeof completionPromise>;
      try {
        [completion] = await Promise.all([completionPromise, put]);
      } catch (error) {
        await handle.cancel().catch(() => undefined);
        await put.catch(() => undefined);
        throw error;
      }
      operation.ioSettled = true;
      if (completion.bytes < 1n || completion.bytes > context.temporaryByteCap)
        throw new ExportPublicationError("EXPORT_INTEGRITY");
      const archivePath = await this.storage.spool.pathForRead(
        writer.objectKey,
        { signal },
      );
      const opened = await openArchive({
        path: archivePath,
        expectedArchiveHash: completion.sha256,
        signal,
      });
      reader = opened;
      await this.drainArchive(
        opened,
        manifest,
        context.temporaryByteCap,
        signal,
      );
      await opened.close();
      reader = undefined;
      if (signal.aborted || parent?.aborted || this.stopping)
        throw new ExportPublicationError("EXPORT_CANCELLED");
      operation.quiet = true;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = undefined;
      const fresh = await this.store.context(command);
      if (!this.samePublication(context, fresh)) {
        throw new ExportPublicationError("EXPORT_LEASE_LOST");
      }
      if (signal.aborted || parent?.aborted || this.stopping)
        throw new ExportPublicationError("EXPORT_CANCELLED");
      if (fresh.sourceGateId !== null)
        await this.requireTransferGate(command, fresh.sourceGateId);
      await this.store.sealAndPublish(command, fresh, writer, completion, {
        signal,
      });
      return {
        jobId: command.jobId,
        sha256: completion.sha256,
        bytes: completion.bytes,
      };
    } catch (error) {
      await this.settleFailure(
        operation,
        command,
        handle,
        reader,
        put,
        parent,
        error,
      );
      throw coded(operation.fault ?? classify(error, parent, signal));
    } finally {
      if (heartbeat) clearInterval(heartbeat);
    }
  }

  private async requireTransferGate(
    command: PublishCapturedCommand,
    gateId: string,
  ): Promise<void> {
    if (!this.assertTransferGate)
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    await this.assertTransferGate({
      workspaceId: command.workspaceId,
      jobId: command.jobId,
      gateId,
    });
  }

  private startHeartbeat(
    operation: LiveOperation,
    command: PublishCapturedCommand,
  ): ReturnType<typeof setInterval> {
    let inflight = false;
    const timer = setInterval(() => {
      if (inflight || operation.controller.signal.aborted) return;
      inflight = true;
      const beat = this.store
        .heartbeat(command)
        .catch((error: unknown) => {
          if (operation.quiet) return;
          operation.fault =
            operation.fault ??
            classify(error, undefined, operation.controller.signal);
          if (!operation.controller.signal.aborted)
            operation.controller.abort();
        })
        .finally(() => {
          inflight = false;
        });
      this.track(beat);
    }, this.heartbeatIntervalMs);
    timer.unref?.();
    return timer;
  }

  private async settleFailure(
    operation: LiveOperation,
    command: PublishCapturedCommand,
    handle: WriteArchiveHandle | undefined,
    reader: { close(): Promise<void> } | undefined,
    put: Promise<void> | undefined,
    parent: AbortSignal | undefined,
    error: unknown,
  ): Promise<void> {
    const code =
      operation.fault ?? classify(error, parent, operation.controller.signal);
    operation.fault = code;
    await handle?.cancel().catch(() => undefined);
    await reader?.close().catch(() => undefined);
    if (put) {
      await put.catch(() => undefined);
      operation.ioSettled = true;
    } else {
      operation.ioSettled = true;
    }
    if (operation.writer) {
      try {
        await this.store.finishWriter(command, operation.writer);
      } catch {
        operation.ioSettled = false;
        this.track(this.store.unknownWriter(command, operation.writer));
      }
    }
    if (operation.ioSettled) {
      try {
        await this.store.fail(command, code);
      } catch {
        this.track(this.store.fail(command, code));
      }
    }
  }

  private track(work: Promise<unknown>): void {
    trackBackground(this.background, work);
  }

  private async scan(
    operation: LiveOperation,
    command: PublishCapturedCommand,
    context: ExportPublicationContext,
    signal: AbortSignal,
  ): Promise<ScanPlan> {
    const files = new Map<string, FilePlan>();
    const sourceIds: Partial<Record<EntityName, string[]>> = {};
    let lineBytes = 0n;
    let rows = 0;
    let scanned = 0;
    let sourceIdBytes = 0;
    for (const expected of context.receipt.entities) {
      if (signal.aborted) throw new ExportPublicationError("EXPORT_CANCELLED");
      const measured = await this.measureEntity(
        operation,
        command,
        context,
        expected,
        sourceIds,
        files,
        signal,
      );
      sourceIdBytes = measured.sourceIdBytes;
      if (
        measured.count !== expected.count ||
        measured.bytes !== BigInt(expected.bytes) ||
        measured.sha256 !== expected.sha256
      )
        throw new ExportPublicationError("EXPORT_INTEGRITY");
      lineBytes += measured.bytes;
      rows += measured.count;
      scanned += expected.scanned;
      if (sourceIdBytes > Number(PRODUCTION_LIMITS.maxManifestBytes))
        throw new ExportPublicationError("EXPORT_INTEGRITY");
    }
    let fileBytes = 0n;
    for (const [sha256, file] of files) {
      if (file.bytes > context.temporaryByteCap)
        throw new ExportPublicationError("EXPORT_INTEGRITY");
      for (const sourceObjectKey of file.sourceObjectKeys) {
        const opened = await this.storage.open(sourceObjectKey, { signal });
        const actual = await digestStream(opened, file.bytes, signal);
        if (actual.sha256 !== sha256 || actual.bytes !== file.bytes)
          throw new ExportPublicationError("EXPORT_INTEGRITY");
      }
      fileBytes += file.bytes;
    }
    if (
      rows !== context.receipt.totalRows ||
      scanned !== context.receipt.scannedRows
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    if (
      lineBytes.toString() !== context.receipt.totalLineBytes ||
      fileBytes.toString() !== context.receipt.totalUniqueFileBytes
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    const allowance = BigInt(context.receipt.manifestAllowanceBytes);
    if (
      lineBytes + fileBytes + allowance !==
      BigInt(context.receipt.totalArchiveBudgetBytes)
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    if (lineBytes + fileBytes > PRODUCTION_LIMITS.maxExpandedBytes)
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    if (1 + ENTITY_NAMES.length + files.size > PRODUCTION_LIMITS.maxEntries)
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    const manifest = validateManifest(
      this.manifest(command, context, sourceIds, files),
    );
    return { manifest, files };
  }

  private async measureEntity(
    operation: LiveOperation,
    command: PublishCapturedCommand,
    context: ExportPublicationContext,
    expected: ExportReceiptEntity,
    sourceIds: Partial<Record<EntityName, string[]>>,
    files: Map<string, FilePlan>,
    signal: AbortSignal,
  ): Promise<{
    count: number;
    bytes: bigint;
    sha256: string;
    sourceIdBytes: number;
  }> {
    const hash = createHash("sha256");
    let count = 0;
    let bytes = 0n;
    let after: number | null = null;
    let expectedOrdinal = 0;
    const ids: string[] = [];
    const seenIds = new Set<string>();
    let sourceIdBytes = sourceByteSize(sourceIds);
    for (;;) {
      if (signal.aborted || operation.fault)
        throw coded(operation.fault ?? "EXPORT_CANCELLED");
      const page = await this.store.page(
        command,
        context,
        expected.name,
        after,
      );
      if (page.length === 0) break;
      if (page.length > PAGE_LIMIT)
        throw new ExportPublicationError("EXPORT_INTEGRITY");
      for (const row of page) {
        if (row.ordinal !== expectedOrdinal)
          throw new ExportPublicationError("EXPORT_INTEGRITY");
        expectedOrdinal += 1;
        this.assertRow(context, expected.name, row);
        const line = lineOf(row.payload);
        if (
          line.byteLength !== row.bytes ||
          createHash("sha256").update(line).digest("hex") !== row.sha256
        )
          throw new ExportPublicationError("EXPORT_INTEGRITY");
        hash.update(line);
        bytes += BigInt(line.byteLength);
        count += 1;
        if (!COMPOSITE.has(expected.name)) {
          if (!UUID_RE.test(row.sourceId) || seenIds.has(row.sourceId))
            throw new ExportPublicationError("EXPORT_INTEGRITY");
          seenIds.add(row.sourceId);
          ids.push(row.sourceId);
          sourceIdBytes += Buffer.byteLength(row.sourceId);
          if (sourceIdBytes > Number(PRODUCTION_LIMITS.maxManifestBytes))
            throw new ExportPublicationError("EXPORT_INTEGRITY");
        }
        if (expected.name === "attachments") this.noteFile(row, files);
        if (bytes > PRODUCTION_LIMITS.maxExpandedBytes)
          throw new ExportPublicationError("EXPORT_INTEGRITY");
      }
      after = page[page.length - 1]?.ordinal ?? after;
      if (page.length < PAGE_LIMIT) break;
    }
    if (count === 0 && hash.digest("hex") !== EMPTY_SHA)
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    const sha256 = count === 0 ? EMPTY_SHA : hash.digest("hex");
    if (!COMPOSITE.has(expected.name)) sourceIds[expected.name] = ids;
    if (
      expected.name === "workspace" &&
      (ids.length !== 1 || ids[0] !== context.workspaceId)
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    return { count, bytes, sha256, sourceIdBytes };
  }

  private noteFile(
    row: StagedExportPageRow,
    files: Map<string, FilePlan>,
  ): void {
    const payload = plain(row.payload);
    const sha256 = typeof payload.sha256 === "string" ? payload.sha256 : "";
    const mime = typeof payload.mime === "string" ? payload.mime : "";
    const declared = payload.byte_size;
    if (
      !/^[0-9a-f]{64}$/.test(sha256) ||
      !MEDIA_RE.test(mime) ||
      row.sourceObjectKey === null
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    const bytes =
      typeof declared === "number"
        ? declared
        : typeof declared === "string"
          ? Number(declared)
          : Number.NaN;
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      (String(bytes) !== String(declared) && typeof declared !== "number")
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    const size = BigInt(bytes);
    const prior = files.get(sha256);
    if (prior && (prior.bytes !== size || prior.mime !== mime))
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    if (!prior)
      files.set(sha256, {
        bytes: size,
        mime,
        sourceObjectKeys: [row.sourceObjectKey],
      });
    else if (!prior.sourceObjectKeys.includes(row.sourceObjectKey))
      prior.sourceObjectKeys.push(row.sourceObjectKey);
  }

  private manifest(
    command: PublishCapturedCommand,
    context: ExportPublicationContext,
    sourceIds: Partial<Record<EntityName, readonly string[]>>,
    files: ReadonlyMap<string, FilePlan>,
  ): ManifestV1 {
    return {
      format: "opensitechat.workspace",
      schema_version: "1.0",
      archive_id: command.jobId,
      created_at: new Date().toISOString(),
      source_app_version: this.appVersion,
      source: {
        workspace_id: context.workspaceId,
        origin_id: context.sourceOriginId,
        ledger_id: context.sourceLedgerId,
        snapshot_at: context.snapshotAt,
        journal_head: {
          cursor: context.throughCursor,
          digest: context.throughDigest,
        },
      },
      scope: { site_ids: context.siteIds },
      source_ids: sourceIds,
      entities: context.receipt.entities.map((entity) => ({
        name: entity.name,
        path: `entities/${entity.name}.ndjson`,
        count: entity.count,
        bytes: entity.bytes,
        sha256: entity.sha256,
      })),
      files: [...files.entries()]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([sha256, file]) => ({
          sha256,
          bytes: file.bytes.toString(),
          media_type: file.mime,
        })),
      dropped_metadata: [...DROPPED_METADATA],
    };
  }

  private async *replayEntity(
    operation: LiveOperation,
    command: PublishCapturedCommand,
    context: ExportPublicationContext,
    name: string,
    manifest: ManifestV1,
    signal: AbortSignal,
  ): AsyncGenerator<Uint8Array> {
    const expected = manifest.entities.find((entity) => entity.name === name);
    if (!expected || !isEntity(name))
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    const hash = createHash("sha256");
    let count = 0;
    let bytes = 0n;
    let after: number | null = null;
    let expectedOrdinal = 0;
    for (;;) {
      if (signal.aborted || operation.controller.signal.aborted)
        throw new ExportPublicationError("EXPORT_CANCELLED");
      const page = await this.store.page(command, context, name, after);
      if (page.length === 0) break;
      for (const row of page) {
        if (row.ordinal !== expectedOrdinal)
          throw new ExportPublicationError("EXPORT_INTEGRITY");
        expectedOrdinal += 1;
        this.assertRow(context, name, row);
        const line = lineOf(row.payload);
        if (
          line.byteLength !== row.bytes ||
          createHash("sha256").update(line).digest("hex") !== row.sha256
        )
          throw new ExportPublicationError("EXPORT_INTEGRITY");
        hash.update(line);
        bytes += BigInt(line.byteLength);
        count += 1;
        yield line;
      }
      after = page[page.length - 1]?.ordinal ?? after;
      if (page.length < PAGE_LIMIT) break;
    }
    const sha256 = count === 0 ? EMPTY_SHA : hash.digest("hex");
    if (
      count !== expected.count ||
      bytes.toString() !== expected.bytes ||
      sha256 !== expected.sha256
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
  }

  private async *replayFile(
    operation: LiveOperation,
    command: PublishCapturedCommand,
    context: ExportPublicationContext,
    files: ReadonlyMap<string, FilePlan>,
    sha256: string,
    signal: AbortSignal,
  ): AsyncGenerator<Uint8Array> {
    const file = files.get(sha256);
    const sourceObjectKey = file?.sourceObjectKeys[0];
    if (!file || sourceObjectKey === undefined)
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    try {
      const fresh = await this.store.context(command);
      if (
        fresh.fence !== context.fence ||
        fresh.snapshotAt !== context.snapshotAt ||
        fresh.workspaceId !== context.workspaceId
      ) {
        operation.fault = "EXPORT_LEASE_LOST";
        throw new ExportPublicationError("EXPORT_LEASE_LOST");
      }
    } catch (error) {
      operation.fault = operation.fault ?? classify(error, undefined, signal);
      throw error;
    }
    if (signal.aborted) throw new ExportPublicationError("EXPORT_CANCELLED");
    const opened = await this.storage.open(sourceObjectKey, { signal });
    const reader = opened.getReader();
    try {
      for (;;) {
        if (signal.aborted)
          throw new ExportPublicationError("EXPORT_CANCELLED");
        const next = await reader.read();
        if (next.done) return;
        yield next.value;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  private assertRow(
    context: ExportPublicationContext,
    entity: EntityName,
    row: StagedExportPageRow,
  ): void {
    const sites = new Set(context.siteIds);
    if (WORKSPACE_SCOPE.has(entity)) {
      if (row.sourceScope !== context.workspaceId)
        throw new ExportPublicationError("EXPORT_INTEGRITY");
    } else if (entity === "canned_replies") {
      if (
        row.sourceScope !== context.workspaceId &&
        !sites.has(row.sourceScope)
      )
        throw new ExportPublicationError("EXPORT_INTEGRITY");
    } else if (!sites.has(row.sourceScope)) {
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    }
    if (row.createdAt !== null && !MICRO_TS.test(row.createdAt))
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    if (
      row.sequence !== null &&
      (!DECIMAL.test(row.sequence) || row.sequence.length > 20)
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    if (entity === "attachments") {
      if (row.sourceObjectKey === null)
        throw new ExportPublicationError("EXPORT_INTEGRITY");
    } else if (row.sourceObjectKey !== null) {
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    }
    const payload = plain(row.payload);
    const family = exportEntityFamily(entity);
    if (family === "core") {
      if (row.createdAt === null || row.sequence === null)
        throw new ExportPublicationError("EXPORT_INTEGRITY");
      if (payload.id !== row.sourceId || payload.created_at !== row.createdAt)
        throw new ExportPublicationError("EXPORT_INTEGRITY");
      if (entity === "workspace") {
        if (payload.id !== context.workspaceId)
          throw new ExportPublicationError("EXPORT_INTEGRITY");
      } else if (payload.workspace_id !== context.workspaceId) {
        throw new ExportPublicationError("EXPORT_INTEGRITY");
      }
      if (entity === "sites") {
        if (payload.id !== row.sourceScope)
          throw new ExportPublicationError("EXPORT_INTEGRITY");
      } else if (
        entity !== "workspace" &&
        payload.site_id !== row.sourceScope
      ) {
        throw new ExportPublicationError("EXPORT_INTEGRITY");
      }
      if (entity === "messages" && payload.seq !== row.sequence)
        throw new ExportPublicationError("EXPORT_INTEGRITY");
      if (entity === "conversations" && payload.next_seq !== row.sequence)
        throw new ExportPublicationError("EXPORT_INTEGRITY");
      return;
    }
    if (family === "knowledge") {
      if (row.sequence !== "0")
        throw new ExportPublicationError("EXPORT_INTEGRITY");
      if (entity !== "knowledge_chunks" && row.createdAt === null)
        throw new ExportPublicationError("EXPORT_INTEGRITY");
    }
  }

  private samePublication(
    context: ExportPublicationContext,
    fresh: ExportPublicationContext,
  ): boolean {
    return (
      fresh.fence === context.fence &&
      fresh.snapshotAt === context.snapshotAt &&
      fresh.quotaReservationId === context.quotaReservationId &&
      fresh.temporaryByteCap === context.temporaryByteCap &&
      fresh.sourceOriginId === context.sourceOriginId &&
      fresh.throughDigest === context.throughDigest &&
      sameVerified(fresh.verified, context.verified)
    );
  }

  private assertRecoveredManifest(
    manifest: ManifestV1,
    context: ExportPublicationContext,
  ): void {
    const verified = context.verified;
    if (verified === null || manifest.archive_id !== verified.objectId)
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    const source = manifest.source;
    if (
      source.workspace_id !== context.workspaceId ||
      source.origin_id !== context.sourceOriginId ||
      source.ledger_id !== context.sourceLedgerId ||
      source.snapshot_at !== context.snapshotAt ||
      source.journal_head.cursor !== context.throughCursor ||
      source.journal_head.digest !== context.throughDigest
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    const sites = manifest.scope.site_ids;
    if (
      sites.length !== context.siteIds.length ||
      sites.some((siteId, index) => siteId !== context.siteIds[index])
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    if (manifest.entities.length !== context.receipt.entities.length)
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    for (let index = 0; index < manifest.entities.length; index += 1) {
      const got = manifest.entities[index];
      const expected = context.receipt.entities[index];
      if (
        got === undefined ||
        expected === undefined ||
        got.name !== expected.name ||
        got.count !== expected.count ||
        got.bytes !== expected.bytes ||
        got.sha256 !== expected.sha256
      )
        throw new ExportPublicationError("EXPORT_INTEGRITY");
    }
  }

  private async drainArchive(
    reader: {
      readonly manifest: ManifestV1;
      readonly entries: readonly PlannedEntry[];
      open(name: string): AsyncIterable<Uint8Array>;
    },
    expected: ManifestV1,
    cap: bigint,
    signal: AbortSignal,
  ): Promise<void> {
    if (
      JSON.stringify(canonicalJsonValue(reader.manifest)) !==
      JSON.stringify(canonicalJsonValue(expected))
    )
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    let expanded = 0n;
    const seen = new Set<string>();
    for (const entry of reader.entries) {
      if (signal.aborted) throw new ExportPublicationError("EXPORT_CANCELLED");
      if (seen.has(entry.name))
        throw new ExportPublicationError("EXPORT_INTEGRITY");
      seen.add(entry.name);
      if (entry.name === "manifest.json") {
        if (
          entry.kind !== "manifest" ||
          typeof entry.expandedBytes !== "bigint" ||
          entry.expandedBytes < 1n
        )
          throw new ExportPublicationError("EXPORT_INTEGRITY");
        expanded += entry.expandedBytes;
        if (expanded > cap || expanded > PRODUCTION_LIMITS.maxExpandedBytes)
          throw new ExportPublicationError("EXPORT_INTEGRITY");
        continue;
      }
      const hash = createHash("sha256");
      let bytes = 0n;
      for await (const chunk of reader.open(entry.name)) {
        if (signal.aborted)
          throw new ExportPublicationError("EXPORT_CANCELLED");
        bytes += BigInt(chunk.byteLength);
        if (
          bytes > cap ||
          expanded + bytes > PRODUCTION_LIMITS.maxExpandedBytes
        )
          throw new ExportPublicationError("EXPORT_INTEGRITY");
        hash.update(chunk);
      }
      expanded += bytes;
      const entity = expected.entities.find((item) => item.path === entry.name);
      if (
        entity &&
        (hash.digest("hex") !== entity.sha256 ||
          bytes.toString() !== entity.bytes)
      )
        throw new ExportPublicationError("EXPORT_INTEGRITY");
      const file = expected.files.find(
        (item) => `files/${item.sha256}` === entry.name,
      );
      if (
        file &&
        (hash.digest("hex") !== file.sha256 || bytes.toString() !== file.bytes)
      )
        throw new ExportPublicationError("EXPORT_INTEGRITY");
    }
    for (const entity of expected.entities) {
      if (!seen.has(entity.path))
        throw new ExportPublicationError("EXPORT_INTEGRITY");
    }
    for (const file of expected.files) {
      if (!seen.has(`files/${file.sha256}`))
        throw new ExportPublicationError("EXPORT_INTEGRITY");
    }
    if (!seen.has("manifest.json"))
      throw new ExportPublicationError("EXPORT_INTEGRITY");
  }
}

function sameVerified(
  left: ExportPublicationContext["verified"],
  right: ExportPublicationContext["verified"],
): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.objectId === right.objectId &&
    left.writerId === right.writerId &&
    left.originId === right.originId &&
    left.hash === right.hash &&
    left.bytes === right.bytes &&
    left.fence === right.fence
  );
}

function trackBackground(
  bucket: Set<Promise<void>>,
  work: Promise<unknown>,
): void {
  const observed = work.then(
    () => undefined,
    () => undefined,
  );
  bucket.add(observed);
  void observed.finally(() => {
    bucket.delete(observed);
  });
}

function finiteMs(value: number | undefined, fallback: number): number {
  const picked = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(picked) || picked < 250 || picked > 10_000)
    throw new ExportPublicationError("EXPORT_IO_FAILED");
  return picked;
}

function classify(
  error: unknown,
  parent: AbortSignal | undefined,
  signal: AbortSignal,
): ExportFailureCode {
  if (parent?.aborted) return "EXPORT_CANCELLED";
  if (error instanceof ExportPublicationError) return error.code;
  if (error instanceof ExportSnapshotError) return "EXPORT_INTEGRITY";
  if (error instanceof ArchiveFormatError) {
    if (
      error.code === "stream_cancelled" &&
      (parent?.aborted || signal.aborted)
    )
      return "EXPORT_CANCELLED";
    return "EXPORT_INTEGRITY";
  }
  if (error instanceof Error && error.name === "AbortError")
    return parent?.aborted || signal.aborted
      ? "EXPORT_CANCELLED"
      : "EXPORT_IO_FAILED";
  return "EXPORT_IO_FAILED";
}

function coded(code: ExportFailureCode): ExportPublicationError {
  return new ExportPublicationError(code);
}

function lineOf(payload: unknown): Uint8Array {
  try {
    return canonicalNdjsonLine(payload);
  } catch (error) {
    if (error instanceof ExportSnapshotError)
      throw new ExportPublicationError("EXPORT_INTEGRITY");
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  }
}

function plain(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new ExportPublicationError("EXPORT_INTEGRITY");
  return value as Record<string, unknown>;
}

function isEntity(name: string): name is EntityName {
  return (ENTITY_NAMES as readonly string[]).includes(name);
}

function sourceByteSize(
  sourceIds: Partial<Record<EntityName, readonly string[]>>,
): number {
  let bytes = 0;
  for (const ids of Object.values(sourceIds)) {
    if (!ids) continue;
    for (const id of ids) bytes += Buffer.byteLength(id);
  }
  return bytes;
}

function capStream(
  source: ReadableStream<Uint8Array>,
  cap: bigint,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let seen = 0n;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (signal.aborted) {
          controller.error(new ExportPublicationError("EXPORT_CANCELLED"));
          return;
        }
        const next = await reader.read();
        if (next.done) {
          controller.close();
          return;
        }
        seen += BigInt(next.value.byteLength);
        if (seen > cap) {
          controller.error(new ExportPublicationError("EXPORT_INTEGRITY"));
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        controller.error(
          error instanceof Error
            ? error
            : new ExportPublicationError("EXPORT_IO_FAILED"),
        );
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

async function digestStream(
  source: ReadableStream<Uint8Array>,
  expectedBytes: bigint,
  signal: AbortSignal,
): Promise<{ sha256: string; bytes: bigint }> {
  const reader = source.getReader();
  const hash = createHash("sha256");
  let bytes = 0n;
  try {
    for (;;) {
      if (signal.aborted) throw new ExportPublicationError("EXPORT_CANCELLED");
      const next = await reader.read();
      if (next.done) break;
      bytes += BigInt(next.value.byteLength);
      if (bytes > expectedBytes)
        throw new ExportPublicationError("EXPORT_INTEGRITY");
      hash.update(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return { sha256: hash.digest("hex"), bytes };
}
