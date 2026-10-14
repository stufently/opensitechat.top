import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Pool } from "pg";
import type { AppConfig } from "../../../packages/contracts/src/config.js";
import type { TombstonePort } from "../../../packages/domain/src/ports/tombstones.js";
import { LocalTombstoneStore } from "../../../packages/adapters/src/privacy/tombstones.js";
import { ProjectTransferGateService } from "../../../packages/adapters/src/portability/transfer/gate-service.js";
import { LocalTransferGateLedger } from "../../../packages/adapters/src/portability/transfer/gate-ledger.js";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{3})?Z$/;
const STOP_MS = 5_000;

type JournalPin = NonNullable<AppConfig["privacyJournal"]>;

type HeadPin = {
  ledgerId: string;
  originId: string;
  retainedFrom: string;
  cursor: string;
  digest: string;
};

type Coverage = {
  ledger_id: string;
  origin_id: string;
  retained_from: string;
  head: { cursor: string; digest: string };
};

export type TransferRuntime = {
  gates?: ProjectTransferGateService;
  journal?: TombstonePort;
  available(): boolean;
  ready(): Promise<boolean>;
  stop(): Promise<void>;
};

function invalid(): never {
  throw new Error("INVALID_TRANSFER_CONFIGURATION");
}

function nests(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
  );
}

function canonicalTimestamp(value: string): string {
  const match = ISO.exec(value);
  if (!match) invalid();
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    invalid();
  const normalized = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${match[7] ?? ".000"}Z`;
  if (new Date(normalized).toISOString() !== normalized) invalid();
  return value;
}

function finiteTime(value: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) invalid();
  return parsed;
}

function absoluteDirectory(value: string): string {
  if (!isAbsolute(value)) invalid();
  const resolved = resolve(value);
  if (
    value === "/tmp" ||
    value.startsWith("/tmp/") ||
    resolved === "/tmp" ||
    resolved.startsWith("/tmp/")
  )
    invalid();
  return resolved;
}

function assertPins(config: AppConfig, transfer: JournalPin): JournalPin {
  const privacy = config.privacyJournal;
  const spool = config.portability?.spoolPath;
  if (!privacy || !spool) invalid();
  const originId = transfer.originId;
  const ledgerId = transfer.ledgerId;
  const privacyLedgerId = privacy.ledgerId;
  if (
    !UUID.test(originId) ||
    !UUID.test(ledgerId) ||
    !UUID.test(privacy.originId) ||
    !UUID.test(privacyLedgerId) ||
    originId !== privacy.originId ||
    (config.runtimeOriginId !== undefined &&
      config.runtimeOriginId !== originId)
  )
    invalid();
  canonicalTimestamp(transfer.requiredFrom);
  canonicalTimestamp(privacy.requiredFrom);
  const directory = absoluteDirectory(transfer.directory);
  const backupDirectory = absoluteDirectory(transfer.backupDirectory);
  const occupied = [
    absoluteDirectory(privacy.directory),
    absoluteDirectory(privacy.backupDirectory),
    resolve(config.storagePath),
    resolve(spool),
  ];
  for (const dir of [directory, backupDirectory]) {
    for (const other of occupied) {
      if (nests(dir, other) || nests(other, dir)) invalid();
    }
  }
  if (nests(directory, backupDirectory) || nests(backupDirectory, directory))
    invalid();
  return privacy;
}

function assertBound(coverage: Coverage, expected: JournalPin): void {
  if (
    coverage.ledger_id !== expected.ledgerId ||
    coverage.origin_id !== expected.originId
  )
    invalid();
  if (finiteTime(coverage.retained_from) > finiteTime(expected.requiredFrom))
    invalid();
}

function pinOf(coverage: Coverage): HeadPin {
  return {
    ledgerId: coverage.ledger_id,
    originId: coverage.origin_id,
    retainedFrom: coverage.retained_from,
    cursor: coverage.head.cursor,
    digest: coverage.head.digest,
  };
}

function sameIdentity(coverage: Coverage, pin: HeadPin): boolean {
  return (
    coverage.ledger_id === pin.ledgerId &&
    coverage.origin_id === pin.originId &&
    coverage.retained_from === pin.retainedFrom
  );
}

function headHeld(coverage: Coverage, pin: HeadPin): boolean {
  let cursor: bigint;
  let pinned: bigint;
  try {
    cursor = BigInt(coverage.head.cursor);
    pinned = BigInt(pin.cursor);
  } catch {
    return false;
  }
  if (cursor < pinned) return false;
  return cursor !== pinned || coverage.head.digest === pin.digest;
}

async function historyRequired(jobs: Pool): Promise<boolean> {
  const result = await jobs.query(
    "SELECT transfer_requires_replay() AS required",
  );
  const required: unknown = result.rows[0]?.required;
  if (required === true) return true;
  if (required === false) return false;
  throw new Error("TRANSFER_CONFIGURATION_REQUIRED");
}

function lifecycle(
  configured: boolean,
  work: {
    ready: (signal: AbortSignal, closed: () => boolean) => Promise<boolean>;
  },
): TransferRuntime {
  const abort = new AbortController();
  const owned = new Set<Promise<unknown>>();
  let closed = false;
  let pendingReady: Promise<boolean> | undefined;
  let draining: Promise<void> | undefined;

  function own<T>(task: Promise<T>): Promise<T> {
    owned.add(task);
    task.then(
      () => {
        owned.delete(task);
      },
      () => {
        owned.delete(task);
      },
    );
    return task;
  }

  function ready(): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    if (pendingReady) return pendingReady;
    const task = own(work.ready(abort.signal, () => closed));
    const published = task.finally(() => {
      if (pendingReady === published) pendingReady = undefined;
    });
    pendingReady = published;
    return published;
  }

  function waitBounded(pending: Promise<unknown>[]): Promise<void> {
    if (pending.length === 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("TRANSFER_STOP_TIMEOUT")),
        STOP_MS,
      );
      let finished = false;
      const finish = (settle: () => void) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        settle();
      };
      void Promise.all(
        pending.map((task) =>
          task.then(
            () => undefined,
            () => undefined,
          ),
        ),
      ).then(
        () => finish(() => resolve()),
        (error: unknown) => finish(() => reject(error)),
      );
    });
  }

  function stop(): Promise<void> {
    closed = true;
    abort.abort();
    if (!draining) {
      const pending = [...owned];
      const current = waitBounded(pending).finally(() => {
        if (draining === current) draining = undefined;
      });
      draining = current;
    }
    return draining;
  }

  return {
    available: () => configured && !closed,
    ready,
    stop,
  };
}

export async function createTransferRuntime(
  config: AppConfig,
  tenants: Pool,
  jobs: Pool,
): Promise<TransferRuntime> {
  const transfer = config.transferJournal;
  if (transfer === undefined) {
    if (await historyRequired(jobs))
      throw new Error("TRANSFER_CONFIGURATION_REQUIRED");
    return lifecycle(false, {
      ready: async (_signal, isClosed) => {
        if (isClosed()) return false;
        const required = await historyRequired(jobs);
        if (isClosed()) return false;
        if (required) throw new Error("TRANSFER_CONFIGURATION_REQUIRED");
        return true;
      },
    });
  }

  const privacy = assertPins(config, transfer);
  const ledger = new LocalTransferGateLedger({
    directory: transfer.directory,
    backupDirectory: transfer.backupDirectory,
    originId: transfer.originId,
  });
  const journal = new LocalTombstoneStore({
    directory: privacy.directory,
    backupDirectory: privacy.backupDirectory,
    originId: privacy.originId,
  });
  const sourceCoverage = await journal.coverage();
  assertBound(sourceCoverage, {
    ...privacy,
    ledgerId: privacy.ledgerId,
    originId: privacy.originId,
    requiredFrom: privacy.requiredFrom,
  });
  if (typeof journal.verifyHead !== "function") invalid();
  await journal.verifyHead({
    cursor: sourceCoverage.head.cursor,
    digest: sourceCoverage.head.digest,
  });
  const gateCoverage = await ledger.coverage();
  assertBound(gateCoverage, transfer);
  const gates = new ProjectTransferGateService(tenants, jobs, ledger, {
    originId: transfer.originId,
    ledgerId: transfer.ledgerId,
    requiredFrom: transfer.requiredFrom,
    sourceJournal: {
      port: journal,
      ledgerId: privacy.ledgerId,
      requiredFrom: privacy.requiredFrom,
    },
  });
  await gates.replay();
  const gatePin = pinOf(await ledger.coverage());
  const sourcePin = pinOf(await journal.coverage());
  assertBound(
    {
      ledger_id: gatePin.ledgerId,
      origin_id: gatePin.originId,
      retained_from: gatePin.retainedFrom,
      head: { cursor: gatePin.cursor, digest: gatePin.digest },
    },
    transfer,
  );
  assertBound(
    {
      ledger_id: sourcePin.ledgerId,
      origin_id: sourcePin.originId,
      retained_from: sourcePin.retainedFrom,
      head: { cursor: sourcePin.cursor, digest: sourcePin.digest },
    },
    privacy,
  );

  const runtime = lifecycle(true, {
    ready: async (signal, isClosed) => {
      try {
        if (isClosed() || signal.aborted) return false;
        const gate = await ledger.coverage({ signal });
        if (
          isClosed() ||
          signal.aborted ||
          !sameIdentity(gate, gatePin) ||
          !headHeld(gate, gatePin)
        )
          return false;
        const source = await journal.coverage({ signal });
        if (
          isClosed() ||
          signal.aborted ||
          !sameIdentity(source, sourcePin) ||
          !headHeld(source, sourcePin) ||
          finiteTime(source.retained_from) > finiteTime(privacy.requiredFrom)
        )
          return false;
        if (typeof journal.verifyHead !== "function") return false;
        await journal.verifyHead({
          cursor: source.head.cursor,
          digest: source.head.digest,
          signal,
        });
        return !isClosed() && !signal.aborted;
      } catch {
        return false;
      }
    },
  });
  return { ...runtime, gates, journal };
}

/** Stop methods settle owned work or report explicit pending/timeout evidence. */
export function unfinishedStop(
  error: unknown,
  seen = new Set<unknown>(),
): boolean {
  if (!error || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  const value = error as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  if (
    value.name === "TimeoutError" ||
    [value.code, value.message].some(
      (item) =>
        typeof item === "string" &&
        /(?:^|_)(?:STOP_TIMEOUT|STOP_PENDING)$/.test(item),
    )
  )
    return true;
  if (
    error instanceof AggregateError &&
    error.errors.some((item) => unfinishedStop(item, seen))
  )
    return true;
  return unfinishedStop(value.cause, seen);
}

/** Closing borrowed pools is permitted only after every stop has terminal evidence. */
export async function closeDrainedPools(
  pools: readonly Pick<Pool, "end">[],
  failures: unknown[],
): Promise<boolean> {
  if (failures.some((error) => unfinishedStop(error))) return false;
  for (const result of await Promise.allSettled(
    pools.map((pool) => pool.end()),
  )) {
    if (result.status === "rejected") failures.push(result.reason);
  }
  return true;
}
