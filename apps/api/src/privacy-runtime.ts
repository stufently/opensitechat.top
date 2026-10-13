import type { Pool, PoolClient } from "pg";
import { DomainError } from "../../../packages/contracts/src/common.js";
import type { AppConfig } from "../../../packages/contracts/src/config.js";
import type { StoragePort } from "../../../packages/domain/src/ports/storage.js";
import type {
  TombstoneCoverage,
  TombstonePort,
} from "../../../packages/domain/src/ports/tombstones.js";
import { PrivacyService } from "../../../packages/domain/src/privacy/deletion.js";
import { RetentionService } from "../../../packages/domain/src/privacy/retention.js";
import { PrivacyQueueCleaner } from "../../../packages/adapters/src/privacy/queue.js";
import { LocalTombstoneStore } from "../../../packages/adapters/src/privacy/tombstones.js";
import { LocalStorage } from "../../../packages/adapters/src/storage/local.js";
import { CompositeStoragePort } from "../../../packages/adapters/src/storage/portability-spool.js";
import { S3Storage } from "../../../packages/adapters/src/storage/s3.js";

export type PrivacyWriterOptions = {
  writerOriginId: string;
  storageKind: "local" | "remote";
};

export type PrivacyRuntime = {
  privacy: PrivacyService;
  retention: RetentionService;
  available: () => boolean;
  ready: () => Promise<boolean>;
  writerOptions?: PrivacyWriterOptions;
  stop: () => Promise<void>;
};

function writerOptions(
  storage: StoragePort,
  originId: string | undefined,
): PrivacyWriterOptions | undefined {
  if (!originId) return undefined;
  const primary =
    storage instanceof CompositeStoragePort ? storage.primary : storage;
  if (primary instanceof LocalStorage)
    return { writerOriginId: originId, storageKind: "local" };
  if (primary instanceof S3Storage)
    return { writerOriginId: originId, storageKind: "remote" };
  return undefined;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("aborted", "AbortError"));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

function transient(error: unknown): boolean {
  return (
    error instanceof DomainError &&
    (error.code === "RETRY_REQUIRED" ||
      error.code === "PRIVACY_COVERAGE_UNAVAILABLE" ||
      error.code === "PRIVACY_JOURNAL_UNAVAILABLE" ||
      error.code === "PRIVACY_UNAVAILABLE")
  );
}

function assertCoverage(
  coverage: TombstoneCoverage,
  journal: NonNullable<AppConfig["privacyJournal"]>,
): void {
  const required = Date.parse(journal.requiredFrom);
  const retained = Date.parse(coverage.retained_from);
  if (
    coverage.ledger_id !== journal.ledgerId ||
    coverage.origin_id !== journal.originId ||
    !Number.isFinite(required) ||
    !Number.isFinite(retained) ||
    required < retained
  )
    throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
}

function cursorBefore(left: string, right: string): boolean {
  if (!/^(0|[1-9][0-9]*)$/.test(left) || !/^(0|[1-9][0-9]*)$/.test(right))
    return true;
  const a = BigInt(left);
  const b = BigInt(right);
  return a < b;
}

const unavailablePort: TombstonePort = {
  coverage() {
    return Promise.reject(new DomainError(503, "PRIVACY_UNAVAILABLE"));
  },
  appendAndSync() {
    return Promise.reject(new DomainError(503, "PRIVACY_UNAVAILABLE"));
  },
  records() {
    return unavailableRecords();
  },
};

async function* unavailableRecords(): ReturnType<TombstonePort["records"]> {
  await unavailablePort.coverage();
  yield* [];
}

async function withJob<T>(
  jobs: Pool,
  signal: AbortSignal,
  read: (client: PoolClient) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const client = await jobs.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('statement_timeout','5000',true), set_config('idle_in_transaction_session_timeout','10000',true)",
    );
    const value = await read(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* release still returns the client */
    }
    throw error;
  } finally {
    client.release();
  }
}

async function replayRequired(
  jobs: Pool,
  signal: AbortSignal,
): Promise<boolean> {
  const value = await withJob(jobs, signal, async (client) => {
    const result = await client.query(
      "SELECT privacy_requires_replay() AS required",
    );
    return result.rows[0]?.required;
  });
  if (typeof value !== "boolean") throw new Error("PRIVACY_REPLAY_REQUIRED");
  return value;
}

export async function createPrivacyRuntime(
  config: AppConfig,
  tenantPool: Pool,
  jobPool: Pool,
  storage: StoragePort,
  blocked: () => boolean | Promise<boolean>,
): Promise<PrivacyRuntime> {
  const abort = new AbortController();
  const journal = config.privacyJournal;
  const originId = journal?.originId ?? config.runtimeOriginId;
  if (
    journal &&
    config.runtimeOriginId &&
    config.runtimeOriginId !== journal.originId
  )
    throw new Error("INVALID_PRIVACY_CONFIGURATION");
  let privacy: PrivacyService | undefined;
  let retention: RetentionService | undefined;
  let cleaner: PrivacyQueueCleaner | undefined;
  let open = true;
  let stopPromise: Promise<void> | undefined;
  const pin: { cursor: string; digest: string } = { cursor: "0", digest: "" };
  const stop = () => {
    open = false;
    abort.abort();
    stopPromise ??= (async () => {
      const failures: unknown[] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stops: Promise<unknown>[] = [];
      if (retention) stops.push(retention.stop());
      if (privacy) stops.push(privacy.stop());
      const settled = Promise.allSettled(stops);
      try {
        await new Promise<void>((resolve, reject) => {
          timer = setTimeout(() => {
            const timeout = new Error("PRIVACY_STOP_TIMEOUT");
            timeout.name = "TimeoutError";
            reject(timeout);
          }, 15_000);
          settled.then((results) => {
            for (const result of results) {
              if (result.status === "rejected") failures.push(result.reason);
            }
            resolve();
          }, reject);
        });
      } catch (error) {
        failures.push(error);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      try {
        await cleaner?.stop();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length > 0) throw failures[0];
    })();
    return stopPromise;
  };
  try {
    const store = journal
      ? new LocalTombstoneStore({
          directory: journal.directory,
          backupDirectory: journal.backupDirectory,
          originId: journal.originId,
        })
      : undefined;
    if (store && journal) {
      assertCoverage(await store.coverage({ signal: abort.signal }), journal);
    }
    if (journal) {
      cleaner = new PrivacyQueueCleaner(config.jobUrl);
      await cleaner.start();
    } else if (await replayRequired(jobPool, abort.signal)) {
      throw new Error("PRIVACY_REPLAY_REQUIRED");
    }
    privacy = new PrivacyService(
      tenantPool,
      storage,
      store ?? unavailablePort,
      {
        hashingKey: config.hashingKey,
        blocked,
        ...(cleaner ? { queue: cleaner } : {}),
      },
    );
    retention = new RetentionService(tenantPool, privacy, {
      hashingKey: config.hashingKey,
      blocked,
    });
    if (store && journal) {
      const deadline = Date.now() + 30_000;
      for (;;) {
        abort.signal.throwIfAborted();
        try {
          assertCoverage(
            await store.coverage({ signal: abort.signal }),
            journal,
          );
          await privacy.reconcile(jobPool, { signal: abort.signal });
          const fresh = await store.coverage({ signal: abort.signal });
          assertCoverage(fresh, journal);
          await privacy.replay(jobPool, {
            expectedLedgerId: journal.ledgerId,
            expectedOriginId: journal.originId,
            requiredFrom: journal.requiredFrom,
            through: fresh.head,
            signal: abort.signal,
          });
          pin.cursor = fresh.head.cursor;
          pin.digest = fresh.head.digest;
          break;
        } catch (error) {
          if (!transient(error) || Date.now() >= deadline) throw error;
          await sleep(
            Math.min(500, Math.max(0, deadline - Date.now())),
            abort.signal,
          );
        }
      }
    }
    const ready = async () => {
      if (!open || abort.signal.aborted) return false;
      try {
        if (!store || !journal)
          return !(await replayRequired(jobPool, abort.signal));
        const coverage = await store.coverage({ signal: abort.signal });
        assertCoverage(coverage, journal);
        if (cursorBefore(coverage.head.cursor, pin.cursor)) return false;
        if (
          coverage.head.cursor === pin.cursor &&
          coverage.head.digest !== pin.digest
        )
          return false;
        return true;
      } catch {
        return false;
      }
    };
    return {
      privacy,
      retention,
      available: () => open && Boolean(store),
      ready,
      writerOptions: writerOptions(storage, originId),
      stop,
    };
  } catch (error) {
    await stop().catch(() => undefined);
    if (journal && !(error instanceof DomainError))
      throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
    throw error;
  }
}
