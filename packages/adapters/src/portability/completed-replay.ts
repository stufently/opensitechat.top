import type { Pool } from "pg";
import { withTenant } from "../../../db/src/tenant-transaction.js";
import type {
  MigrationAuthorityPort,
  MigrationSourceProof,
} from "../../../domain/src/ports/migration-authority.js";
import type { TombstonePort } from "../../../domain/src/ports/tombstones.js";
import type { PrivacyService } from "../../../domain/src/privacy/deletion.js";
import { commandKeyId } from "../../../domain/src/privacy/tombstones.js";
import { mapRetiredTombstone } from "../../../domain/src/portability/mapped-intents.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const CURSOR_RE = /^(0|[1-9][0-9]{0,39})$/;
const PROOF_KEYS = [
  "archiveHash",
  "archiveObjectId",
  "requiredFrom",
  "retirementId",
  "snapshotAt",
  "snapshotHead",
  "sourceArtifactId",
  "sourceGateId",
  "sourceLedgerId",
  "sourceOriginId",
  "sourceWorkspaceId",
  "targetWorkspaceId",
  "through",
] as const;

export interface CompletedReplayOptions {
  readonly jobPool: Pool;
  readonly claim: {
    readonly workspaceId: string;
    readonly jobId: string;
    readonly fence: number;
  };
  readonly originId: string;
  readonly expectedLedgerId: string;
  readonly requiredFrom: string;
  readonly hashingKey: string;
  readonly journal: TombstonePort;
  readonly privacy: PrivacyService;
  readonly authorityFor: (
    workspaceId: string,
    enrollmentId: string,
  ) => Promise<MigrationAuthorityPort>;
  readonly signal: AbortSignal;
}

interface ReplayContext {
  readonly importJobId: string;
  readonly requestedAt: string;
  readonly enrollmentId: string;
  readonly authority: MigrationSourceProof;
}

type SourceBinding = Awaited<ReturnType<MigrationAuthorityPort["acquire"]>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejection(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error("portability replay refused");
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch (error) {
    throw rejection(error);
  }
}

function mustUuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new Error(`invalid replay ${label}`);
  }
  return value;
}

function mustText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) {
    throw new Error(`invalid replay ${label}`);
  }
  return value;
}

function mustHash(value: unknown, label: string): string {
  if (typeof value !== "string" || !HASH_RE.test(value)) {
    throw new Error(`invalid replay ${label}`);
  }
  return value;
}

function mustCursor(value: unknown, label: string): string {
  if (typeof value !== "string" || !CURSOR_RE.test(value)) {
    throw new Error(`invalid replay ${label}`);
  }
  return value;
}

function canonicalTimestamp(value: unknown, label: string): string {
  const date =
    value instanceof Date
      ? value
      : typeof value === "string" || typeof value === "number"
        ? new Date(value)
        : undefined;
  if (date === undefined || Number.isNaN(date.getTime())) {
    throw new Error(`invalid replay ${label}`);
  }
  return date.toISOString();
}

function mustPosition(
  value: unknown,
  label: string,
): { readonly cursor: string; readonly digest: string } {
  if (!isRecord(value)) throw new Error(`invalid replay ${label}`);
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "cursor" || keys[1] !== "digest") {
    throw new Error(`invalid replay ${label}`);
  }
  return {
    cursor: mustCursor(value.cursor, `${label} cursor`),
    digest: mustHash(value.digest, `${label} digest`),
  };
}

function parseProof(value: unknown, workspaceId: string): MigrationSourceProof {
  if (!isRecord(value)) throw new Error("invalid replay authority");
  const keys = Object.keys(value).sort();
  if (
    keys.length !== PROOF_KEYS.length ||
    PROOF_KEYS.some((key, index) => keys[index] !== key)
  ) {
    throw new Error("invalid replay authority");
  }
  const targetWorkspaceId = mustUuid(
    value.targetWorkspaceId,
    "targetWorkspaceId",
  );
  if (targetWorkspaceId !== workspaceId) {
    throw new Error("invalid replay authority");
  }
  return {
    sourceGateId: mustUuid(value.sourceGateId, "sourceGateId"),
    retirementId: mustUuid(value.retirementId, "retirementId"),
    sourceArtifactId: mustUuid(value.sourceArtifactId, "sourceArtifactId"),
    archiveObjectId: mustUuid(value.archiveObjectId, "archiveObjectId"),
    archiveHash: mustHash(value.archiveHash, "archiveHash"),
    targetWorkspaceId,
    sourceWorkspaceId: mustUuid(value.sourceWorkspaceId, "sourceWorkspaceId"),
    sourceOriginId: mustUuid(value.sourceOriginId, "sourceOriginId"),
    sourceLedgerId: mustUuid(value.sourceLedgerId, "sourceLedgerId"),
    requiredFrom: mustText(value.requiredFrom, "requiredFrom"),
    snapshotAt: mustText(value.snapshotAt, "snapshotAt"),
    snapshotHead: mustPosition(value.snapshotHead, "snapshotHead"),
    through: mustPosition(value.through, "through"),
  };
}

function parseContext(value: unknown, workspaceId: string): ReplayContext {
  const parsed = parseJson(value);
  if (!isRecord(parsed)) throw new Error("invalid replay context");
  const keys = Object.keys(parsed).sort();
  if (
    keys.length !== 4 ||
    keys[0] !== "authority" ||
    keys[1] !== "enrollment_id" ||
    keys[2] !== "import_job_id" ||
    keys[3] !== "requested_at"
  ) {
    throw new Error("invalid replay context");
  }
  return {
    importJobId: mustUuid(parsed.import_job_id, "import_job_id"),
    requestedAt: canonicalTimestamp(parsed.requested_at, "requested_at"),
    enrollmentId: mustUuid(parsed.enrollment_id, "enrollment_id"),
    authority: parseProof(parsed.authority, workspaceId),
  };
}

function sourceRecordJson(record: unknown): string {
  if (!isRecord(record) || !("intent" in record) || !("receipt" in record)) {
    throw new Error("invalid replay source record");
  }
  return JSON.stringify({ intent: record.intent, receipt: record.receipt });
}

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  return new DOMException("The operation was aborted", "AbortError");
}

function sameAbort(
  error: unknown,
  heartbeatError: unknown,
  signal: AbortSignal,
): boolean {
  if (heartbeatError === undefined) return false;
  if (error === heartbeatError || error === signal.reason) return true;
  return error instanceof DOMException && error.name === "AbortError";
}

/**
 * Replays retired source tombstones onto one claimed completed-import job.
 * The caller owns this promise until it settles, including acquire and close.
 */
export async function runCompletedReplay(
  options: CompletedReplayOptions,
): Promise<void> {
  const workspaceId = options.claim.workspaceId;
  const jobId = options.claim.jobId;
  const fence = options.claim.fence;
  const internal = new AbortController();
  const forwardAbort = (): void => {
    if (!internal.signal.aborted) internal.abort(options.signal.reason);
  };
  if (options.signal.aborted) forwardAbort();
  else options.signal.addEventListener("abort", forwardAbort, { once: true });

  let pendingHeartbeat: Promise<void> | undefined;
  let heartbeatError: unknown;
  const timer = setInterval(() => {
    try {
      if (internal.signal.aborted || pendingHeartbeat !== undefined) return;
      startHeartbeat();
    } catch (error) {
      if (heartbeatError === undefined) heartbeatError = error;
      if (!internal.signal.aborted) internal.abort(error);
    }
  }, 5000);

  function stop(): void {
    if (heartbeatError !== undefined) throw heartbeatError;
    if (internal.signal.aborted) throw abortReason(internal.signal);
  }

  function startHeartbeat(): Promise<void> {
    if (pendingHeartbeat !== undefined) return pendingHeartbeat;
    const settled = withTenant(options.jobPool, workspaceId, async (tx) => {
      await tx.query(
        "SELECT public.portability_heartbeat($1::uuid, $2::integer)",
        [jobId, fence],
      );
    }).then(
      () => undefined,
      (error: unknown) => {
        if (heartbeatError === undefined) heartbeatError = error;
        if (!internal.signal.aborted) internal.abort(error);
      },
    );
    const tracked = settled.finally(() => {
      if (pendingHeartbeat === tracked) pendingHeartbeat = undefined;
    });
    pendingHeartbeat = tracked;
    return tracked;
  }

  async function queryValue<T extends Record<string, unknown>>(
    sql: string,
    params: readonly unknown[],
  ): Promise<T | undefined> {
    return withTenant(options.jobPool, workspaceId, async (tx) => {
      const result = await tx.query<T>(sql, [...params]);
      return result.rows[0];
    });
  }

  async function reconcile(): Promise<void> {
    stop();
    try {
      await options.privacy.reconcile(options.jobPool, {
        signal: internal.signal,
      });
    } catch (error) {
      if (
        sameAbort(error, heartbeatError, internal.signal) &&
        heartbeatError !== undefined
      ) {
        throw heartbeatError;
      }
      throw error;
    }
  }

  let binding: SourceBinding | undefined;
  let failure: unknown;
  let closeError: unknown;
  try {
    stop();
    await startHeartbeat();
    stop();

    const contextRow = await queryValue<{ value: unknown }>(
      "SELECT public.portability_replay_context($1::uuid, $2::integer) AS value",
      [jobId, fence],
    );
    const context = parseContext(contextRow?.value, workspaceId);
    stop();

    const coverage = await options.journal.coverage({
      signal: internal.signal,
    });
    const requiredAt = Date.parse(options.requiredFrom);
    const retainedAt = Date.parse(coverage.retained_from);
    if (
      coverage.origin_id !== options.originId ||
      coverage.ledger_id !== options.expectedLedgerId ||
      !Number.isFinite(requiredAt) ||
      !Number.isFinite(retainedAt) ||
      retainedAt > requiredAt
    ) {
      throw new Error("portability replay coverage refused");
    }
    stop();

    const authority = await options.authorityFor(
      workspaceId,
      context.enrollmentId,
    );
    stop();
    binding = await authority.acquire({
      targetWorkspaceId: workspaceId,
      archiveHash: context.authority.archiveHash,
      archiveObjectId: context.authority.archiveObjectId,
      signal: internal.signal,
    });
    await binding.assertCurrent();
    stop();

    const proofJson = JSON.stringify(binding.proof);
    await withTenant(options.jobPool, workspaceId, async (tx) => {
      await tx.query(
        "SELECT public.portability_replay_bind($1::uuid, $2::integer, $3::jsonb)",
        [jobId, fence, proofJson],
      );
    });
    stop();

    const proof = binding.proof;
    const pins = {
      sourceWorkspaceId: proof.sourceWorkspaceId,
      sourceOriginId: proof.sourceOriginId,
      sourceLedgerId: proof.sourceLedgerId,
      targetWorkspaceId: workspaceId,
      targetOriginId: options.originId,
      targetCommandKeyId: commandKeyId(options.hashingKey),
      importJobId: context.importJobId,
      requestedAt: context.requestedAt,
    };
    const lookup = {
      async resolve(entity: "visitors" | "conversations", sourceId: string) {
        stop();
        const row = await queryValue<{ id: string | null }>(
          "SELECT public.portability_replay_resolve($1::uuid, $2::integer, $3::text, $4::uuid) AS id",
          [jobId, fence, entity, sourceId],
        );
        const id = row?.id ?? null;
        if (id === null) return { kind: "outside_archive" as const };
        return {
          kind: "mapped" as const,
          id: mustUuid(id, "resolved target"),
        };
      },
    };

    let mappedCount = 0;
    for await (const record of binding.records()) {
      stop();
      const mapped = await mapRetiredTombstone(pins, record, lookup, {
        signal: internal.signal,
      });
      if (mapped.kind !== "intent") continue;
      const intent = mapped.intent;
      const sourceJson = sourceRecordJson(record);
      const intentJson = JSON.stringify(intent);
      stop();
      await withTenant(options.jobPool, workspaceId, async (tx) => {
        await tx.query(
          "SELECT public.portability_replay_associate($1::uuid, $2::integer, $3::jsonb, $4::jsonb)",
          [jobId, fence, sourceJson, intentJson],
        );
      });
      stop();
      await options.journal.appendAndSync(intent, { signal: internal.signal });
      mappedCount += 1;
      if (mappedCount % 100 === 0) await reconcile();
    }

    await reconcile();
    await binding.assertCurrent();
    clearInterval(timer);
    if (pendingHeartbeat) await pendingHeartbeat;
    stop();
    await withTenant(options.jobPool, workspaceId, async (tx) => {
      stop();
      await tx.query(
        "SELECT public.portability_replay_complete($1::uuid, $2::integer, $3::jsonb)",
        [jobId, fence, proofJson],
      );
      stop();
    });
    stop();
  } catch (error) {
    failure = error;
  } finally {
    clearInterval(timer);
    options.signal.removeEventListener("abort", forwardAbort);
    for (;;) {
      const beat = pendingHeartbeat;
      if (beat === undefined) break;
      try {
        await beat;
      } catch (error) {
        if (heartbeatError === undefined) heartbeatError = error;
      }
    }
    if (binding !== undefined) {
      try {
        await binding.close();
      } catch (error) {
        closeError = error;
      }
    }
  }

  if (
    failure !== undefined &&
    !sameAbort(failure, heartbeatError, internal.signal)
  ) {
    throw failure;
  }
  if (heartbeatError !== undefined) throw heartbeatError;
  if (closeError !== undefined) throw closeError;
  if (failure !== undefined) throw failure;
}
