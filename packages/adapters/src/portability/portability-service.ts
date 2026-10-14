import { createHmac } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import type { Pool } from "pg";
import { DomainError } from "../../../contracts/src/common.js";
import type { MigrationAuthorityPort } from "../../../domain/src/ports/migration-authority.js";
import type {
  ImportQuotaInput,
  PortabilityQuotaPort,
} from "../../../domain/src/ports/portability-quota.js";
import type { PrivacyService } from "../../../domain/src/privacy/deletion.js";
import {
  EXPORT_ARCHIVE_BUDGET,
  EXPORT_MANIFEST_ALLOWANCE,
} from "../../../domain/src/portability/export-snapshot.js";
import {
  ImportValidationError,
  validateArchive,
  type ImportValidationResult,
} from "../../../domain/src/portability/import-validation.js";
import {
  ENTITY_NAMES,
  ArchiveFormatError,
  type ManifestV1,
} from "../../../domain/src/portability/protocol/archive-types.js";
import type {
  TombstoneCoverage,
  TombstonePort,
} from "../../../domain/src/ports/tombstones.js";
import { openArchive, type ArchiveReader } from "./zip.js";
import { runCompletedReplay } from "./completed-replay.js";
import { PortabilityExportPublisher } from "./export-publisher.js";
import { ImportRunnerError, PortabilityImportRunner } from "./import-runner.js";
import { PortabilityExportSnapshotStore } from "./export-snapshot-store.js";
import {
  ExportPublicationError,
  PortabilityExportStore,
} from "./export-store.js";
import type { CompositeStoragePort } from "../storage/portability-spool.js";
import { withTenant } from "../../../db/src/tenant-transaction.js";
import type { ProjectTransferGateService } from "./transfer/gate-service.js";

export interface PortabilityActor {
  readonly workspaceId: string;
  readonly membershipId: string;
  readonly userId: string;
}

export interface PortabilityServiceOptions {
  readonly hashingKey: string;
  readonly originId: string;
  readonly appVersion: string;
  readonly journal: TombstonePort;
  readonly expectedLedgerId: string;
  readonly requiredFrom: string;
  readonly maximumArchiveBytes?: bigint;
  readonly transferGates?: ProjectTransferGateService;
  readonly imports?: {
    readonly privacy: PrivacyService;
    readonly authorityFor: (
      workspaceId: string,
      enrollmentId: string,
    ) => Promise<MigrationAuthorityPort>;
  };
}

export interface PortabilityValidationView {
  readonly valid: boolean;
  readonly counts: Readonly<Record<string, number>>;
  readonly expanded_bytes: string;
  readonly materialized_file_bytes: string;
  readonly sites: number;
  readonly invitations: number;
  readonly knowledgeSources: number;
  readonly knowledgeChunks: number;
  readonly dialogsByUtcMonth: readonly {
    readonly month: string;
    readonly count: number;
  }[];
  readonly warnings: readonly string[];
  readonly errors: readonly {
    readonly code: string;
    readonly entry?: string;
    readonly line?: number;
  }[];
}

export interface PortabilityJobView {
  readonly id: string;
  readonly kind: "export" | "validate" | "import" | "replay";
  readonly state: string;
  readonly validation?: PortabilityValidationView;
}

export interface PortabilityDownload {
  readonly objectKey: string;
  readonly sha256: string;
  readonly bytes: bigint;
  readonly expiresAt: string;
  readonly fence: number;
}

interface ClaimedJob {
  readonly workspaceId: string;
  readonly jobId: string;
  readonly fence: number;
}

interface WorkerContext {
  readonly jobId: string;
  readonly workspaceId: string;
  readonly fence: number;
  readonly kind: string;
  readonly phase: string;
  readonly state: string;
  readonly siteIds: readonly string[];
  readonly sourceOriginId: string | null;
  readonly sourceLedgerId: string | null;
  readonly requiredFrom: string | null;
  readonly throughCursor: string | null;
  readonly throughDigest: string | null;
}

interface ImportWorkerContext {
  readonly archiveHash: string;
  readonly objectKey: string;
  readonly targetOwnerEmail: string;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CLEANUP_BATCHES = 16;
const STOP_BUDGET_MS = 15_000;

/**
 * Ordinary export: admit on the tenant pool, then one claimed job per tick.
 * Journal coverage is read outside the tenant transaction. File deletion is
 * outside it as well. Stop aborts the tick and the publisher together.
 */
export class PortabilityService {
  private readonly snapshots: PortabilityExportSnapshotStore;
  private readonly store: PortabilityExportStore;
  private readonly publisher: PortabilityExportPublisher;
  private readonly abort = new AbortController();
  private readonly archiveCap: bigint;
  private readonly runners = new Set<PortabilityImportRunner>();
  private inflight: Promise<void> | null = null;
  private stopping = false;

  constructor(
    private readonly tenantPool: Pool,
    private readonly jobPool: Pool,
    private readonly storage: CompositeStoragePort,
    private readonly quota: PortabilityQuotaPort,
    private readonly options: PortabilityServiceOptions,
  ) {
    this.archiveCap = options.maximumArchiveBytes ?? EXPORT_ARCHIVE_BUDGET;
    if (
      this.archiveCap <= EXPORT_MANIFEST_ALLOWANCE ||
      this.archiveCap > EXPORT_ARCHIVE_BUDGET
    ) {
      throw unavailable();
    }
    this.snapshots = new PortabilityExportSnapshotStore(jobPool);
    this.store = new PortabilityExportStore(tenantPool, jobPool, quota, {
      hashingKey: options.hashingKey,
    });
    const gates = options.transferGates;
    this.publisher = new PortabilityExportPublisher(storage, this.store, {
      originId: options.originId,
      appVersion: options.appVersion,
      stopTimeoutMs: 5_000,
      ...(gates
        ? {
            assertTransferGate: async (scope: {
              workspaceId: string;
              jobId: string;
              gateId: string;
            }): Promise<void> => {
              const actual = await gates.assertExport(scope);
              if (actual !== scope.gateId)
                throw new ExportPublicationError("EXPORT_INTEGRITY");
            },
          }
        : {}),
    });
  }

  async requestExport(
    actor: PortabilityActor,
    input: { siteIds?: readonly string[] },
    idempotencyKey: string,
  ): Promise<PortabilityJobView> {
    this.open();
    const scope = actorOf(actor);
    const key = uuid(idempotencyKey, inputError());
    const explicit = input?.siteIds !== undefined;
    const requested = explicit ? sortedSites(input.siteIds) : [];
    await this.checkedCoverage();
    const id = await withTenant(
      this.tenantPool,
      scope.workspaceId,
      async (tx) => {
        const gate = await tx.query<{ mode: string; lifecycle: string }>(
          "SELECT mode, lifecycle FROM public.workspaces WHERE id = $1::uuid FOR UPDATE",
          [scope.workspaceId],
        );
        if (gate.rows.length !== 1 || gate.rows[0]!.lifecycle !== "active")
          throw denied();
        if (!admitsStoredMode(gate.rows[0]!.mode)) throw unavailable();
        const created = await tx.query<{ id: string }>(
          `SELECT public.portability_request_export(
           $1::text, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid[], $7::boolean
         ) AS id`,
          [
            requestHash(this.options.hashingKey, explicit, requested),
            requesterHash(this.options.hashingKey, scope.userId),
            key,
            scope.membershipId,
            scope.userId,
            explicit ? requested : null,
            explicit,
          ],
        );
        const jobId = created.rows[0]?.id;
        if (!jobId) throw unavailable();
        await this.quota.reserveTemporaryUpTo(tx, {
          jobId,
          kind: "export",
          archiveHash: null,
          maximumBytes: this.archiveCap.toString(10),
        });
        return jobId;
      },
    ).catch((error: unknown) => {
      throw this.publicError(error);
    });
    return this.job(scope, id);
  }

  async requestTransferExport(
    actor: PortabilityActor,
    input: { gateId: string },
    idempotencyKey: string,
  ): Promise<PortabilityJobView> {
    this.open();
    const scope = actorOf(actor);
    const gateId = uuid(input?.gateId, inputError());
    const key = uuid(idempotencyKey, inputError());
    if (!this.options.transferGates) throw unavailable();
    await this.checkedCoverage();
    const id = await withTenant(
      this.tenantPool,
      scope.workspaceId,
      async (tx) => {
        const locked = await tx.query<{ mode: string; lifecycle: string }>(
          "SELECT mode, lifecycle FROM public.workspaces WHERE id = $1::uuid FOR UPDATE",
          [scope.workspaceId],
        );
        if (locked.rows.length !== 1 || locked.rows[0]!.lifecycle !== "active")
          throw denied();
        if (!admitsStoredMode(locked.rows[0]!.mode)) throw unavailable();
        const created = await tx.query<{ id: string }>(
          `SELECT public.transfer_request_export(
           $1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::text
         ) AS id`,
          [
            gateId,
            requestHash(this.options.hashingKey, false, []),
            requesterHash(this.options.hashingKey, scope.userId),
            key,
            scope.membershipId,
            scope.userId,
          ],
        );
        const jobId = created.rows[0]?.id;
        if (!jobId) throw unavailable();
        await this.quota.reserveTemporaryUpTo(tx, {
          jobId,
          kind: "export",
          archiveHash: null,
          maximumBytes: this.archiveCap.toString(10),
        });
        return jobId;
      },
    ).catch((error: unknown) => {
      throw this.publicError(error);
    });
    await this.options.transferGates.bindExport({
      workspaceId: scope.workspaceId,
      gateId,
      jobId: id,
    });
    return this.job(scope, id);
  }

  async requestValidation(
    actor: PortabilityActor,
    input: { archiveRef: string; sha256: string },
    idempotencyKey: string,
  ): Promise<PortabilityJobView> {
    this.open();
    const scope = actorOf(actor);
    const archiveRef = uuid(input?.archiveRef, inputError());
    const sha256 = hashText(input?.sha256, inputError());
    const key = uuid(idempotencyKey, inputError());
    const id = await withTenant(
      this.tenantPool,
      scope.workspaceId,
      async (tx) => {
        const created = await tx.query<{ id: string }>(
          `SELECT public.portability_request_validation(
           $1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::text
         ) AS id`,
          [
            archiveRef,
            sha256,
            key,
            scope.membershipId,
            scope.userId,
            requesterHash(this.options.hashingKey, scope.userId),
          ],
        );
        const jobId = created.rows[0]?.id;
        if (!jobId) throw unavailable();
        return jobId;
      },
    ).catch((error: unknown) => {
      throw this.publicError(error);
    });
    return this.job(scope, id);
  }

  async requestImport(
    actor: PortabilityActor,
    input: { readonly validationId: string },
    idempotencyKey: string,
  ): Promise<PortabilityJobView> {
    this.open();
    const scope = actorOf(actor);
    const validationId = uuid(input?.validationId, inputError());
    const key = uuid(idempotencyKey, inputError());
    if (!this.options.imports)
      throw new DomainError(503, "PORTABILITY_AUTHORITY_REQUIRED");
    const id = await withTenant(
      this.tenantPool,
      scope.workspaceId,
      async (tx) => {
        const created = await tx.query<{ result: unknown }>(
          `SELECT public.portability_runtime_prepare_import(
             $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text
           ) AS result`,
          [
            validationId,
            key,
            scope.membershipId,
            scope.userId,
            requesterHash(this.options.hashingKey, scope.userId),
          ],
        );
        const prepared = preparedImport(created.rows[0]?.result);
        const reserved = await this.quota.reserve(tx, {
          ...prepared.dimensions,
          jobId: prepared.id,
          archiveHash: prepared.archiveHash,
        });
        await this.quota.bindArchive(tx, {
          reservationId: reserved.id,
          jobId: prepared.id,
          archiveHash: prepared.archiveHash,
        });
        return prepared.id;
      },
    ).catch((error: unknown) => {
      throw this.publicError(error);
    });
    return this.job(scope, id);
  }

  async requestReplay(
    actor: PortabilityActor,
    input: { readonly importJobId: string },
    idempotencyKey: string,
  ): Promise<PortabilityJobView> {
    this.open();
    const scope = actorOf(actor);
    const importId = uuid(input?.importJobId, inputError());
    const key = uuid(idempotencyKey, inputError());
    if (!this.options.imports)
      throw new DomainError(503, "PORTABILITY_AUTHORITY_REQUIRED");
    const id = await withTenant(
      this.tenantPool,
      scope.workspaceId,
      async (tx) => {
        const result = await tx.query<{ id: string }>(
          "SELECT public.portability_request_replay($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text) AS id",
          [
            importId,
            key,
            scope.membershipId,
            scope.userId,
            requesterHash(this.options.hashingKey, scope.userId),
          ],
        );
        return uuid(result.rows[0]?.id, unavailable());
      },
    ).catch((error: unknown) => {
      throw this.publicError(error);
    });
    return this.job(scope, id);
  }

  async job(actor: PortabilityActor, id: string): Promise<PortabilityJobView> {
    this.open();
    const scope = actorOf(actor);
    const jobId = uuid(id, denied());
    const status = await withTenant(
      this.tenantPool,
      scope.workspaceId,
      async (tx) => {
        const result = await tx.query<{ status: unknown }>(
          "SELECT public.portability_job_status($1::uuid, $2::uuid, $3::text) AS status",
          [jobId, scope.membershipId, scope.userId],
        );
        return result.rows[0]?.status;
      },
    ).catch((error: unknown) => {
      throw this.publicError(error);
    });
    return viewOf(status, jobId);
  }

  async tick(): Promise<void> {
    if (this.stopping || this.abort.signal.aborted) return;
    if (this.inflight) return this.inflight;
    const run = this.runTick();
    this.inflight = run;
    try {
      await run;
    } finally {
      if (this.inflight === run) this.inflight = null;
    }
  }

  async download(
    actor: PortabilityActor,
    id: string,
  ): Promise<PortabilityDownload> {
    this.open();
    const scope = actorOf(actor);
    const jobId = uuid(id, denied());
    try {
      const proof = await this.store.download(
        {
          workspaceId: scope.workspaceId,
          membershipId: scope.membershipId,
          userId: scope.userId,
        },
        jobId,
      );
      return {
        objectKey: proof.objectKey,
        sha256: proof.sha256,
        bytes: proof.bytes,
        expiresAt: proof.expiresAt,
        fence: proof.fence,
      };
    } catch (error) {
      throw this.publicError(error);
    }
  }

  async cancel(
    actor: PortabilityActor,
    id: string,
  ): Promise<PortabilityJobView> {
    this.open();
    const scope = actorOf(actor);
    const jobId = uuid(id, denied());
    const current = await this.job(scope, jobId);
    if (current.kind === "replay")
      throw new DomainError(409, "PORTABILITY_REPLAY_REQUIRED");
    const status = await withTenant(
      this.tenantPool,
      scope.workspaceId,
      async (tx) => {
        const statement =
          current.kind === "import"
            ? "SELECT public.portability_cancel_import($1::uuid, $2::uuid, $3::text) AS status"
            : current.kind === "validate"
              ? "SELECT public.portability_cancel_validation($1::uuid, $2::uuid, $3::text) AS status"
              : "SELECT public.portability_cancel_export($1::uuid, $2::uuid, $3::text) AS status";
        const result = await tx.query<{ status: unknown }>(statement, [
          jobId,
          scope.membershipId,
          scope.userId,
        ]);
        return result.rows[0]?.status;
      },
    ).catch((error: unknown) => {
      throw this.publicError(error);
    });
    return viewOf(status, jobId);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (!this.abort.signal.aborted) this.abort.abort();
    const pending = this.inflight;
    let publisherStop: Promise<unknown>;
    try {
      publisherStop = this.publisher.stop().then(
        () => undefined,
        (error: unknown) => error,
      );
    } catch (error) {
      publisherStop = Promise.resolve(error);
    }
    const drains: Promise<unknown>[] = [publisherStop];
    if (pending) {
      drains.push(
        pending.then(
          () => undefined,
          (error: unknown) => error,
        ),
      );
    }
    for (const runner of this.runners) {
      drains.push(this.stopRunner(runner));
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    const finished = Promise.all(drains).then((results) => {
      let terminal: unknown;
      let pendingDrain = false;
      for (const result of results) {
        if (result === undefined) continue;
        if (isStopPending(result)) pendingDrain = true;
        else if (terminal === undefined) terminal = result;
      }
      if (pendingDrain) throw new DomainError(503, "PORTABILITY_STOP_PENDING");
      if (terminal !== undefined) throw terminal;
    });
    void finished.then(
      () => undefined,
      () => undefined,
    );
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        if (!expired) reject(new DomainError(503, "PORTABILITY_STOP_PENDING"));
      }, STOP_BUDGET_MS);
    });
    try {
      await Promise.race([finished, deadline]);
    } finally {
      expired = true;
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async runTick(): Promise<void> {
    if (this.stopping || this.abort.signal.aborted) return;
    try {
      await this.expireOne();
      if (this.abort.signal.aborted) return;
      await this.drainRunners();
      if (this.runners.size > 0 || this.abort.signal.aborted) return;
      const claimed = await this.claimOne();
      if (!claimed) return;
      await this.advance(claimed);
    } catch (error) {
      throw this.publicError(error);
    }
  }

  private async expireOne(): Promise<void> {
    const lifecycle = await this.jobPool.query<{
      workspace_id: string;
      id: string;
    }>(
      "SELECT workspace_id::text,id::text FROM public.portability_lifecycle_due(1)",
    );
    const due = lifecycle.rows[0];
    if (due) {
      await withTenant(this.jobPool, due.workspace_id, (tx) =>
        tx.query("SELECT public.portability_lifecycle_expire($1::uuid)", [
          due.id,
        ]),
      );
    }
    const found = await this.jobPool.query<{
      workspace_id: string;
      id: string;
    }>(
      "SELECT workspace_id::text, id::text FROM public.portability_expired_exports(100)",
    );
    const row = found.rows[0];
    if (!row) return;
    await withTenant(this.jobPool, row.workspace_id, async (tx) => {
      await tx.query("SELECT public.portability_expire_export($1::uuid)", [
        row.id,
      ]);
    });
  }

  private async claimOne(): Promise<ClaimedJob | null> {
    const claimed = await this.jobPool.query<{
      workspace_id: string;
      id: string;
      fence: number;
    }>(
      "SELECT workspace_id::text, id::text, fence FROM public.claim_portability_job()",
    );
    const row = claimed.rows[0];
    if (!row) return null;
    return { workspaceId: row.workspace_id, jobId: row.id, fence: row.fence };
  }

  private async advance(claimed: ClaimedJob): Promise<void> {
    const dispatched = await this.dispatch(claimed);
    if (dispatched.phase === "cleanup") {
      if (dispatched.kind === "import" && this.options.imports) {
        await this.options.imports.privacy.reconcile(this.jobPool, {
          signal: this.abort.signal,
        });
      }
      await this.collect(claimed, dispatched.kind);
      return;
    }
    if (dispatched.kind === "replay") {
      const imports = this.options.imports;
      if (!imports)
        throw new DomainError(503, "PORTABILITY_AUTHORITY_REQUIRED");
      try {
        await runCompletedReplay({
          jobPool: this.jobPool,
          claim: claimed,
          originId: this.options.originId,
          expectedLedgerId: this.options.expectedLedgerId,
          requiredFrom: this.options.requiredFrom,
          hashingKey: this.options.hashingKey,
          journal: this.options.journal,
          privacy: imports.privacy,
          authorityFor: imports.authorityFor,
          signal: this.abort.signal,
        });
      } catch (error) {
        if (!this.stopping && !this.abort.signal.aborted) {
          await this.workerRetry(claimed, error).catch(() => undefined);
        }
        throw error;
      }
      return;
    }
    if (dispatched.kind === "import") {
      if (dispatched.phase === "cleanup") return;
      await this.runImport(claimed, dispatched.enrollmentId);
      return;
    }
    if (dispatched.kind !== "export" && dispatched.kind !== "validate") return;
    const context = await this.context(claimed);
    if (context.kind === "validate") {
      await this.validateClaimed(claimed);
      return;
    }
    if (context.kind !== "export") return;
    if (context.phase === "cleanup" || context.state === "revoked") {
      await this.collect(claimed);
      return;
    }
    if (context.phase === "objects") {
      await this.publisher.publishCaptured(claimed, {
        signal: this.abort.signal,
      });
      return;
    }
    if (context.phase === "admit") await this.startExport(claimed);
    let cursor = context.throughCursor;
    let digest = context.throughDigest;
    if (context.sourceOriginId === null) {
      const coverage = await this.checkedCoverage();
      await this.pin(claimed, coverage);
      cursor = coverage.head.cursor;
      digest = coverage.head.digest;
    } else if (!this.pinsMatch(context)) {
      await this.failClosed(claimed);
      throw journalError();
    }
    if (cursor === null || digest === null) throw journalError();
    if (this.options.transferGates) {
      await this.options.transferGates.assertExport({
        workspaceId: claimed.workspaceId,
        jobId: claimed.jobId,
      });
    }
    await this.snapshots.capture({
      jobId: claimed.jobId,
      fence: claimed.fence,
      workspaceId: claimed.workspaceId,
      siteIds: context.siteIds,
      entities: [...ENTITY_NAMES],
      limits: {
        statementTimeoutMs: 10_000,
        jobTimeoutMs: 10_000,
        maxRows: Number.MAX_SAFE_INTEGER,
        maxArchiveBytes: this.archiveCap,
      },
      journalClaim: {
        cursor,
        digest,
        sampledOutsideTransaction: true,
      },
      operator: {
        originId: this.options.originId,
        ledgerId: this.options.expectedLedgerId,
        privacyEpoch: "0",
      },
      signal: this.abort.signal,
    });
    await this.publisher.publishCaptured(claimed, {
      signal: this.abort.signal,
    });
  }

  private async collect(claimed: ClaimedJob, kind = "export"): Promise<void> {
    const prefix = `portability-spool/${claimed.jobId}/`;
    let keys: readonly string[] = [];
    try {
      await this.heartbeat(claimed);
      keys = await this.pendingKeys(claimed);
    } catch (error) {
      if (!hold(error)) throw error;
      keys = [];
    }
    for (const key of keys) {
      if (this.abort.signal.aborted) return;
      if (
        !key.startsWith(prefix) &&
        !key.startsWith(`${claimed.workspaceId}/portability/${claimed.jobId}/`)
      )
        throw unavailable();
      await this.storage.delete(key, { signal: this.abort.signal });
      if (!(await this.absent(key))) return;
      try {
        await this.objectDone(claimed, key);
      } catch (error) {
        if (hold(error)) return;
        throw error;
      }
    }
    for (let batch = 0; batch < CLEANUP_BATCHES; batch += 1) {
      if (this.abort.signal.aborted) return;
      await this.heartbeat(claimed).catch((error: unknown) => {
        if (!hold(error)) throw error;
      });
      try {
        if (await this.cleanupSql(claimed, kind)) return;
      } catch (error) {
        if (hold(error)) return;
        throw error;
      }
    }
  }

  private async validateClaimed(claimed: ClaimedJob): Promise<void> {
    const read = new AbortController();
    const stopRead = () => {
      if (!read.signal.aborted) read.abort(this.abort.signal.reason);
    };
    if (this.abort.signal.aborted) stopRead();
    else this.abort.signal.addEventListener("abort", stopRead, { once: true });
    let wake: (() => void) | undefined;
    let stopped = false;
    const parent = this.abort.signal;
    const watch = (async () => {
      while (!stopped && !parent.aborted) {
        await new Promise<void>((resolve) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const finish = () => {
            if (timer !== undefined) clearTimeout(timer);
            parent.removeEventListener("abort", finish);
            resolve();
          };
          wake = finish;
          timer = setTimeout(finish, 1000);
          if (parent.aborted) finish();
          else parent.addEventListener("abort", finish, { once: true });
        });
        if (stopped || parent.aborted) return;
        await this.heartbeat(claimed);
        await this.importContext(claimed);
      }
    })();
    void watch.then(
      () => undefined,
      (error: unknown) => {
        if (!read.signal.aborted)
          read.abort(error instanceof Error ? error : undefined);
      },
    );
    let reader: ArchiveReader | undefined;
    let outcome: "complete" | "archive" | "stop" | "raise" = "raise";
    let raised: unknown;
    try {
      const current = await this.importContext(claimed);
      if (read.signal.aborted) {
        outcome = "stop";
      } else {
        const path = await this.storage.spool.pathForRead(current.objectKey, {
          signal: read.signal,
        });
        reader = await openArchive({
          path,
          expectedArchiveHash: current.archiveHash,
          signal: read.signal,
        });
        const owned = reader;
        const manifest = owned.manifest;
        reader = undefined;
        const measured = await validateArchive(owned, {
          archiveHash: current.archiveHash,
          maxRows: Number.MAX_SAFE_INTEGER,
          targetOwnerEmail: current.targetOwnerEmail,
          signal: read.signal,
        });
        if (read.signal.aborted || this.abort.signal.aborted || this.stopping)
          outcome = "stop";
        else {
          stopped = true;
          wake?.();
          await watch;
          if (read.signal.aborted || this.abort.signal.aborted || this.stopping)
            outcome = "stop";
          else {
            await this.completeMeasured(claimed, manifest, measured);
            outcome = "complete";
          }
        }
      }
    } catch (error) {
      if (this.stopping || this.abort.signal.aborted || read.signal.aborted)
        outcome = "stop";
      else if (isArchiveDefect(error)) outcome = "archive";
      else {
        outcome = "raise";
        raised = error;
      }
    } finally {
      stopped = true;
      wake?.();
      this.abort.signal.removeEventListener("abort", stopRead);
      if (reader) await reader.close().catch(() => undefined);
      await watch.catch((error: unknown) => {
        if (outcome === "complete") outcome = "raise";
        if (outcome === "raise" && raised === undefined) raised = error;
      });
    }
    if (outcome === "stop" || outcome === "complete") return;
    if (outcome === "archive") {
      await this.failValidation(claimed);
      return;
    }
    throw raised;
  }

  private async dispatch(claimed: ClaimedJob): Promise<{
    readonly kind: string;
    readonly phase: string;
    readonly state: string;
    readonly enrollmentId: string | null;
  }> {
    const raw = await withTenant(
      this.jobPool,
      claimed.workspaceId,
      async (tx) => {
        const result = await tx.query<{ result: unknown }>(
          "SELECT public.portability_worker_dispatch($1::uuid, $2::integer) AS result",
          [claimed.jobId, claimed.fence],
        );
        return result.rows[0]?.result;
      },
    );
    const row = record(raw);
    const kind = text(row, "kind");
    const phase = text(row, "phase");
    const state = text(row, "state");
    const enrollmentId =
      row.enrollment_id === null || row.enrollment_id === undefined
        ? null
        : uuid(row.enrollment_id, unavailable());
    if (kind === "import" && phase !== "cleanup" && enrollmentId === null)
      throw unavailable();
    return { kind, phase, state, enrollmentId };
  }

  private async runImport(
    claimed: ClaimedJob,
    enrollmentId: string | null,
  ): Promise<void> {
    const imports = this.options.imports;
    if (!imports) throw new DomainError(503, "PORTABILITY_AUTHORITY_REQUIRED");
    const enrollment = uuid(enrollmentId, unavailable());
    let runner: PortabilityImportRunner | undefined;
    let failure: unknown;
    try {
      const authority = await imports.authorityFor(
        claimed.workspaceId,
        enrollment,
      );
      if (this.stopping || this.abort.signal.aborted) throw unavailable();
      runner = new PortabilityImportRunner(
        this.tenantPool,
        this.jobPool,
        this.storage,
        this.quota,
        {
          hashingKey: this.options.hashingKey,
          originId: this.options.originId,
          journal: this.options.journal,
          privacy: imports.privacy,
          authority,
        },
      );
      this.runners.add(runner);
      await runner.execute(claimed, { signal: this.abort.signal });
    } catch (error) {
      failure = error;
    } finally {
      if (runner) {
        try {
          await runner.stop();
          this.runners.delete(runner);
        } catch (stopError) {
          if (failure === undefined || isStopPending(stopError))
            failure = stopError;
        }
      }
    }
    if (failure === undefined) return;
    const retained = runner !== undefined && this.runners.has(runner);
    if (!retained && !this.stopping && !this.abort.signal.aborted) {
      try {
        await this.workerRetry(claimed, failure);
      } catch {
        // A stale or finished lease stays 42501. The work error remains.
      }
    }
    throw failure;
  }

  private async workerRetry(
    claimed: ClaimedJob,
    error: unknown,
  ): Promise<void> {
    await withTenant(this.jobPool, claimed.workspaceId, async (tx) => {
      await tx.query(
        "SELECT public.portability_worker_retry($1::uuid, $2::integer, $3::text)",
        [claimed.jobId, claimed.fence, retryCode(error)],
      );
    });
  }

  private async drainRunners(): Promise<void> {
    for (const runner of [...this.runners]) {
      await this.stopRunner(runner);
    }
  }

  private stopRunner(runner: PortabilityImportRunner): Promise<unknown> {
    return runner.stop().then(
      () => {
        this.runners.delete(runner);
        return undefined;
      },
      (error: unknown) => error,
    );
  }

  private async importContext(
    claimed: ClaimedJob,
  ): Promise<ImportWorkerContext> {
    const raw = await withTenant(
      this.jobPool,
      claimed.workspaceId,
      async (tx) => {
        const result = await tx.query<{ context: unknown }>(
          "SELECT public.portability_import_worker_context($1::uuid, $2::integer) AS context",
          [claimed.jobId, claimed.fence],
        );
        return result.rows[0]?.context;
      },
    );
    const row = record(raw);
    if (
      text(row, "id") !== claimed.jobId ||
      text(row, "workspace_id") !== claimed.workspaceId
    ) {
      throw unavailable();
    }
    if (text(row, "kind") !== "validate") throw unavailable();
    return {
      archiveHash: hashText(row.archive_hash, unavailable()),
      objectKey: text(row, "object_key"),
      targetOwnerEmail: text(row, "target_owner_email"),
    };
  }

  private async completeMeasured(
    claimed: ClaimedJob,
    manifest: ManifestV1,
    measured: ImportValidationResult,
  ): Promise<void> {
    if (this.abort.signal.aborted || this.stopping) return;
    await withTenant(this.jobPool, claimed.workspaceId, async (tx) => {
      if (this.abort.signal.aborted || this.stopping) throw unavailable();
      await tx.query(
        "SELECT public.portability_complete_validation($1::uuid, $2::integer, $3::jsonb, $4::jsonb)",
        [
          claimed.jobId,
          claimed.fence,
          JSON.stringify(manifest),
          JSON.stringify(measuredResult(measured)),
        ],
      );
      if (this.abort.signal.aborted || this.stopping) throw unavailable();
    });
  }

  private async failValidation(claimed: ClaimedJob): Promise<void> {
    await withTenant(this.jobPool, claimed.workspaceId, async (tx) => {
      await tx.query(
        "SELECT public.portability_validation_fail($1::uuid, $2::integer, $3::text)",
        [claimed.jobId, claimed.fence, "IMPORT_ARCHIVE_INVALID"],
      );
    }).catch((error: unknown) => {
      if (!hold(error)) throw error;
    });
  }

  private async context(claimed: ClaimedJob): Promise<WorkerContext> {
    const raw = await withTenant(
      this.jobPool,
      claimed.workspaceId,
      async (tx) => {
        const result = await tx.query<{ context: unknown }>(
          "SELECT public.portability_export_worker_context($1::uuid, $2::integer) AS context",
          [claimed.jobId, claimed.fence],
        );
        return result.rows[0]?.context;
      },
    );
    const row = record(raw);
    const jobId = text(row, "job_id");
    const workspaceId = text(row, "workspace_id");
    const fence = numberValue(row.fence);
    if (
      jobId !== claimed.jobId ||
      workspaceId !== claimed.workspaceId ||
      fence !== claimed.fence
    ) {
      throw unavailable();
    }
    return {
      jobId,
      workspaceId,
      fence,
      kind: text(row, "kind"),
      phase: text(row, "phase"),
      state: text(row, "state"),
      siteIds: textList(row.site_ids),
      sourceOriginId: optionalText(row.source_origin_id),
      sourceLedgerId: optionalText(row.source_ledger_id),
      requiredFrom: optionalText(row.required_from),
      throughCursor: optionalText(row.through_cursor),
      throughDigest: optionalText(row.through_digest),
    };
  }

  private pinsMatch(context: WorkerContext): boolean {
    return (
      context.sourceOriginId === this.options.originId &&
      context.sourceLedgerId === this.options.expectedLedgerId &&
      sameInstant(context.requiredFrom, this.options.requiredFrom)
    );
  }

  private async checkedCoverage(): Promise<TombstoneCoverage> {
    let coverage: TombstoneCoverage;
    try {
      coverage = await this.options.journal.coverage({
        signal: this.abort.signal,
      });
    } catch (error) {
      if (this.stopping || this.abort.signal.aborted) throw unavailable();
      throw journalErrorFrom(error);
    }
    const required = Date.parse(this.options.requiredFrom);
    const retained = Date.parse(coverage.retained_from);
    if (
      coverage.origin_id !== this.options.originId ||
      coverage.ledger_id !== this.options.expectedLedgerId ||
      !Number.isFinite(required) ||
      required > Date.now() ||
      !Number.isFinite(retained) ||
      retained > required ||
      !/^(0|[1-9][0-9]*)$/.test(coverage.head.cursor) ||
      !/^[0-9a-f]{64}$/.test(coverage.head.digest)
    ) {
      throw journalError();
    }
    return coverage;
  }

  private async startExport(claimed: ClaimedJob): Promise<void> {
    await withTenant(this.jobPool, claimed.workspaceId, async (tx) => {
      await tx.query(
        "SELECT public.portability_export_start($1::uuid, $2::integer)",
        [claimed.jobId, claimed.fence],
      );
    });
  }

  private async pin(
    claimed: ClaimedJob,
    coverage: TombstoneCoverage,
  ): Promise<void> {
    const gate = this.options.transferGates
      ? await this.options.transferGates.assertExport({
          workspaceId: claimed.workspaceId,
          jobId: claimed.jobId,
        })
      : null;
    await withTenant(this.jobPool, claimed.workspaceId, async (tx) => {
      await tx.query(
        `SELECT public.portability_export_pin_source(
           $1::uuid, $2::integer, $3::uuid, $4::uuid, $5::timestamptz, $6::numeric, $7::text, $8::uuid
         )`,
        [
          claimed.jobId,
          claimed.fence,
          this.options.originId,
          this.options.expectedLedgerId,
          this.options.requiredFrom,
          coverage.head.cursor,
          coverage.head.digest,
          gate,
        ],
      );
    });
  }

  private async failClosed(claimed: ClaimedJob): Promise<void> {
    await withTenant(this.jobPool, claimed.workspaceId, async (tx) => {
      await tx.query(
        "SELECT public.portability_export_fail($1::uuid, $2::integer, 'EXPORT_INTEGRITY')",
        [claimed.jobId, claimed.fence],
      );
    }).catch(() => undefined);
  }

  private async heartbeat(claimed: ClaimedJob): Promise<void> {
    await withTenant(this.jobPool, claimed.workspaceId, async (tx) => {
      await tx.query(
        "SELECT public.portability_heartbeat($1::uuid, $2::integer)",
        [claimed.jobId, claimed.fence],
      );
    });
  }

  private async pendingKeys(claimed: ClaimedJob): Promise<readonly string[]> {
    const result = await withTenant(
      this.jobPool,
      claimed.workspaceId,
      async (tx) => {
        return tx.query<{ object_key: string }>(
          "SELECT object_key FROM public.portability_pending_objects($1::uuid, $2::integer)",
          [claimed.jobId, claimed.fence],
        );
      },
    );
    return result.rows.map((row) => row.object_key);
  }

  private async objectDone(claimed: ClaimedJob, key: string): Promise<void> {
    await withTenant(this.jobPool, claimed.workspaceId, async (tx) => {
      await tx.query(
        "SELECT public.portability_object_done($1::uuid, $2::integer, $3::text)",
        [claimed.jobId, claimed.fence, key],
      );
    });
  }

  private async cleanupSql(
    claimed: ClaimedJob,
    kind: string,
  ): Promise<boolean> {
    const result = await withTenant(
      this.jobPool,
      claimed.workspaceId,
      async (tx) => {
        return tx.query<{ done: boolean }>(
          kind === "export"
            ? "SELECT public.portability_export_cleanup($1::uuid, $2::integer) AS done"
            : "SELECT public.portability_lifecycle_cleanup($1::uuid, $2::integer) AS done",
          [claimed.jobId, claimed.fence],
        );
      },
    );
    return result.rows[0]?.done === true;
  }

  private async absent(key: string): Promise<boolean> {
    try {
      const stream = await this.storage.open(key, {
        signal: this.abort.signal,
      });
      await stream.cancel();
      return false;
    } catch (error) {
      const missing = error as {
        code?: string;
        name?: string;
        message?: string;
        $metadata?: { httpStatusCode?: number };
      };
      if (
        missing?.code === "ENOENT" ||
        missing?.message === "SPOOL_NOT_FOUND" ||
        ((missing?.name === "NoSuchKey" || missing?.name === "NotFound") &&
          missing?.$metadata?.httpStatusCode === 404)
      )
        return true;
      throw error;
    }
  }

  private open(): void {
    if (this.stopping || this.abort.signal.aborted) throw unavailable();
  }

  private publicError(error: unknown): DomainError {
    if (error instanceof DomainError) return error;
    if (isStopPending(error))
      return new DomainError(503, "PORTABILITY_STOP_PENDING");
    if (this.stopping || this.abort.signal.aborted) return unavailable();
    const state = sqlState(error);
    if (state === "P0047")
      return new DomainError(503, "PORTABILITY_AUTHORITY_REQUIRED");
    if (state === "23505") return new DomainError(409, "PORTABILITY_CONFLICT");
    if (state === "42501" && /selfhosted/i.test(sqlMessage(error)))
      return unavailable();
    if (state === "42501") return denied();
    if (state === "22023") return inputError();
    if (
      error instanceof ExportPublicationError &&
      error.code === "EXPORT_LEASE_LOST"
    )
      return denied();
    return unavailable();
  }
}

function actorOf(actor: PortabilityActor): PortabilityActor {
  return {
    workspaceId: uuid(actor?.workspaceId, denied()),
    membershipId: uuid(actor?.membershipId, denied()),
    userId: user(actor?.userId),
  };
}

function sortedSites(siteIds: readonly string[] | undefined): string[] {
  if (!Array.isArray(siteIds)) throw inputError();
  const sorted = siteIds.map((siteId) => uuid(siteId, inputError()));
  sorted.sort();
  return sorted;
}

function requestHash(
  hashingKey: string,
  explicit: boolean,
  siteIds: readonly string[],
): string {
  const mac = createHmac("sha256", hashingKey);
  mac.update(explicit ? "export\0v1\0explicit\0" : "export\0v1\0default");
  if (explicit) mac.update(siteIds.join("\0"));
  return mac.digest("hex");
}

function requesterHash(hashingKey: string, userId: string): string {
  return createHmac("sha256", hashingKey)
    .update("requester\0v1\0")
    .update(userId, "utf8")
    .digest("hex");
}

function viewOf(status: unknown, jobId: string): PortabilityJobView {
  const row = record(status);
  const kind = text(row, "kind");
  if (
    text(row, "id") !== jobId ||
    (kind !== "export" &&
      kind !== "validate" &&
      kind !== "import" &&
      kind !== "replay")
  )
    throw denied();
  const view: PortabilityJobView = {
    id: jobId,
    kind,
    state: text(row, "state"),
  };
  if (
    !Object.hasOwn(row, "validation") ||
    row.validation === null ||
    row.validation === undefined
  )
    return view;
  return { ...view, validation: validationView(row.validation) };
}

function validationView(value: unknown): PortabilityValidationView {
  const row = record(value);
  const allowed = [
    "counts",
    "dialogsByUtcMonth",
    "errors",
    "expanded_bytes",
    "invitations",
    "knowledgeChunks",
    "knowledgeSources",
    "materialized_file_bytes",
    "sites",
    "valid",
    "warnings",
  ];
  for (const key of Object.keys(row)) {
    if (!allowed.includes(key)) throw denied();
  }
  return {
    valid: bool(row.valid),
    counts: countMap(row.counts),
    expanded_bytes: decimalText(row.expanded_bytes),
    materialized_file_bytes: decimalText(row.materialized_file_bytes),
    sites: safeInt(row.sites),
    invitations: safeInt(row.invitations),
    knowledgeSources: safeInt(row.knowledgeSources),
    knowledgeChunks: safeInt(row.knowledgeChunks),
    dialogsByUtcMonth: dialogs(row.dialogsByUtcMonth),
    warnings: warningList(row.warnings),
    errors: issueList(row.errors),
  };
}

function preparedImport(value: unknown): {
  readonly id: string;
  readonly archiveHash: string;
  readonly dimensions: ImportQuotaInput;
} {
  const row = record(value);
  const allowed = ["archive_hash", "dimensions", "id", "state"];
  for (const key of Object.keys(row)) {
    if (!allowed.includes(key)) throw unavailable();
  }
  const state = text(row, "state");
  if (!/^[a-z_]{1,32}$/.test(state)) throw unavailable();
  return {
    id: uuid(text(row, "id"), unavailable()),
    archiveHash: hashText(row.archive_hash, unavailable()),
    dimensions: importDimensions(row.dimensions),
  };
}

function importDimensions(value: unknown): ImportQuotaInput {
  const row = record(value);
  const allowed = [
    "dialogsByUtcMonth",
    "invitations",
    "kind",
    "knowledgeChunks",
    "knowledgeSources",
    "materializedBytes",
    "sites",
    "temporaryBytes",
  ];
  for (const key of Object.keys(row)) {
    if (!allowed.includes(key)) throw unavailable();
  }
  if (text(row, "kind") !== "import") throw unavailable();
  const temporaryBytes = decimalText(row.temporaryBytes);
  if (temporaryBytes !== "0") throw unavailable();
  return {
    kind: "import",
    sites: safeInt(row.sites),
    invitations: safeInt(row.invitations),
    temporaryBytes,
    materializedBytes: decimalText(row.materializedBytes),
    knowledgeSources: safeInt(row.knowledgeSources),
    knowledgeChunks: safeInt(row.knowledgeChunks),
    dialogsByUtcMonth: dialogs(row.dialogsByUtcMonth),
  };
}

function retryCode(error: unknown): string {
  const code =
    error instanceof DomainError
      ? error.code
      : error instanceof ImportRunnerError
        ? error.code
        : sqlState(error) === "P0047"
          ? "PORTABILITY_AUTHORITY_REQUIRED"
          : "PORTABILITY_RETRY";
  if (
    code === "PORTABILITY_AUTHORITY_REQUIRED" ||
    code === "TRANSFER_REPLAY_REQUIRED" ||
    code === "PORTABILITY_IO" ||
    code === "PORTABILITY_RETRY"
  ) {
    return code;
  }
  return "PORTABILITY_RETRY";
}

function isStopPending(error: unknown): boolean {
  if (error instanceof DomainError)
    return error.code === "PORTABILITY_STOP_PENDING";
  return error instanceof ImportRunnerError && error.code === "STOP_TIMEOUT";
}

function measuredResult(
  result: ImportValidationResult,
): Record<string, unknown> {
  const dialogsByUtcMonth = Object.entries(result.dialogsByUtcMonth)
    .map(([month, count]) => ({ month, count }))
    .sort((left, right) =>
      left.month < right.month ? -1 : left.month > right.month ? 1 : 0,
    );
  return {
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
    dialogsByUtcMonth,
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
}

function isArchiveDefect(error: unknown): boolean {
  if (sqlState(error) !== "") return false;
  if (error instanceof DomainError || error instanceof ImportValidationError)
    return false;
  return error instanceof ArchiveFormatError;
}

function hashText(value: unknown, error: DomainError): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw error;
  return value;
}

function bool(value: unknown): boolean {
  if (typeof value !== "boolean") throw unavailable();
  return value;
}

function decimalText(value: unknown): string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value))
    throw unavailable();
  return value;
}

function safeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw unavailable();
  return value;
}

function countMap(value: unknown): Readonly<Record<string, number>> {
  const row = record(value);
  const counts: Record<string, number> = {};
  for (const key of Object.keys(row)) counts[key] = safeInt(row[key]);
  return counts;
}

function dialogs(
  value: unknown,
): readonly { readonly month: string; readonly count: number }[] {
  if (!Array.isArray(value)) throw unavailable();
  return value.map((item) => {
    const row = record(item);
    const month = text(row, "month");
    if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month)) throw unavailable();
    return { month, count: safeInt(row.count) };
  });
}

function warningList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) throw unavailable();
  return value.map((item) => {
    if (typeof item !== "string" || !/^[a-z0-9_]{1,64}$/.test(item))
      throw unavailable();
    return item;
  });
}

function issueList(value: unknown): readonly {
  readonly code: string;
  readonly entry?: string;
  readonly line?: number;
}[] {
  if (!Array.isArray(value)) throw unavailable();
  return value.map((item) => {
    const row = record(item);
    const code = text(row, "code");
    if (!/^[a-z0-9_]{1,64}$/.test(code)) throw unavailable();
    const issue: { code: string; entry?: string; line?: number } = { code };
    if (row.entry !== undefined) issue.entry = text(row, "entry");
    if (row.line !== undefined) issue.line = safeInt(row.line);
    return issue;
  });
}

function journalError(): DomainError {
  return new DomainError(409, "PORTABILITY_JOURNAL");
}

function journalErrorFrom(error: unknown): DomainError {
  if (error instanceof DomainError) return error;
  return journalError();
}

const STORED_PORTABILITY_MODES: ReadonlySet<string> = new Set([
  "saas",
  "selfhosted",
]);

function admitsStoredMode(mode: string): boolean {
  return STORED_PORTABILITY_MODES.has(mode);
}

function denied(): DomainError {
  return new DomainError(403, "PORTABILITY_DENIED");
}

function unavailable(): DomainError {
  return new DomainError(503, "PORTABILITY_UNAVAILABLE");
}

function inputError(): DomainError {
  return new DomainError(400, "PORTABILITY_INPUT_INVALID");
}

function uuid(value: unknown, error: DomainError): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) throw error;
  return value.toLowerCase();
}

function user(value: unknown): string {
  if (typeof value !== "string" || value === "" || value.length > 256)
    throw denied();
  return value;
}

function hold(error: unknown): boolean {
  const state = sqlState(error);
  return state === "42501" || state === "55000" || state === "P0002";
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

function sqlMessage(error: unknown): string {
  if (typeof error !== "object" || error === null || !("message" in error))
    return "";
  const message = (error as { message: unknown }).message;
  return typeof message === "string" ? message : "";
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      return record(JSON.parse(value));
    } catch {
      throw unavailable();
    }
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw denied();
  return value as Record<string, unknown>;
}

function text(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== "string" || value === "") throw unavailable();
  return value;
}

function optionalText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== "string" || value === "") throw unavailable();
  return value;
}

function textList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) throw unavailable();
  return value.map((item) => {
    if (typeof item !== "string" || item === "") throw unavailable();
    return item;
  });
}

function numberValue(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return Number(value);
  throw unavailable();
}

function sameInstant(stored: string | null, configured: string): boolean {
  if (stored === null) return false;
  try {
    return (
      Temporal.Instant.from(stored).epochNanoseconds ===
      Temporal.Instant.from(configured).epochNanoseconds
    );
  } catch {
    return false;
  }
}
