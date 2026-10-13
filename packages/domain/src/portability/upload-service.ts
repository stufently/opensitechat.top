import { createHash, randomUUID } from "node:crypto";
import { DomainError } from "../../../contracts/src/common.js";
import type { StoragePort } from "../ports/storage.js";

/** 10 GiB expanded archive plus 64 MiB upload framing, the frozen upload cap. */
export const UPLOAD_BYTE_CEILING = 10n * 1024n ** 3n + 64n * 1024n ** 2n;
const DEFAULT_STOP_MS = 5000;
const DEFAULT_HEARTBEAT_MS = 5000;
const DEFAULT_RECEIPT_RETRY_MS = 1000;
const DEFAULT_CHUNK_BYTES = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OCTET = "application/octet-stream";

/**
 * Closed upload failure. `code` is the stable machine value. This is not a
 * ZIP validation result and it never means the archive was published.
 */
export class UploadClosedError extends Error {
  readonly code: string;
  constructor(code: string, options?: { cause?: unknown }) {
    super(code, options);
    this.name = "UploadClosedError";
    this.code = code;
  }
}

/**
 * Root builds this from the session after a fresh admin check.
 * `userId` is the account text (not required to be a UUID). `membershipId` is
 * the canonical membership UUID. No client role flag is accepted.
 */
export type TrustedUploadContext = {
  readonly workspaceId: string;
  readonly membershipId: string;
  readonly userId: string;
};

/**
 * Identifiers are server-generated. There is no caller storage key, SQL, JSON
 * document, or table name. `maximumBytes` is the server request passed into
 * quota reservation, not Content-Length. The committed admission may be lower.
 */
export type UploadBeginInput = {
  readonly jobId: string;
  readonly writerId: string;
  readonly objectId: string;
  readonly originId: string;
  readonly workspaceId: string;
  readonly membershipId: string;
  readonly userId: string;
  readonly maximumBytes: bigint;
};

/** Returned only after the store transaction has committed. */
export type UploadAdmission = {
  readonly jobId: string;
  readonly writerId: string;
  readonly objectId: string;
  readonly originId: string;
  readonly workspaceId: string;
  readonly membershipId: string;
  readonly userId: string;
  readonly fence: number;
  readonly reservationId: string;
  readonly objectKey: string;
  readonly maximumBytes: bigint;
};

export type UploadMeasurement = {
  readonly sha256: string;
  readonly bytes: bigint;
};

export type ServerArchiveRef = {
  readonly id: string;
  readonly sha256: string;
  readonly compressed_bytes: string;
};

/**
 * Internal DB-adapter seam. Calls return after commit and do not run storage,
 * delete, or network inside the transaction. There is no quota-release method.
 * `markWriterUnknown` is for a still-unsettled local I/O promise or a terminal
 * proof that cannot be persisted. A settled storage rejection uses
 * `finishLocalWriter` instead. See UPLOAD-CONTRACT.md.
 */
export interface UploadJobStore {
  begin(input: UploadBeginInput): Promise<UploadAdmission>;
  heartbeat(admission: UploadAdmission): Promise<void>;
  finishLocalWriter(admission: UploadAdmission): Promise<void>;
  markWriterUnknown(admission: UploadAdmission): Promise<void>;
  publish(
    admission: UploadAdmission,
    measured: UploadMeasurement,
  ): Promise<void>;
  enqueueCleanup(admission: UploadAdmission): Promise<void>;
}

export type UploadServiceOptions = {
  readonly originId: string;
  readonly maximumBytes: bigint;
  readonly now?: () => Date;
  readonly heartbeatIntervalMs?: number;
  readonly stopTimeoutMs?: number;
  readonly receiptRetryMs?: number;
  readonly maxChunkBytes?: number;
};

type Operation = {
  readonly controller: AbortController;
  done: Promise<ServerArchiveRef>;
  readonly wakeups: Set<() => void>;
  detachParent: () => void;
  limit: boolean;
  closed: boolean;
  receiptError: unknown;
  byteCap: bigint;
  inputCancel: Promise<void> | undefined;
};

/**
 * Bounded streaming upload outside any tenant transaction.
 * Production storage is the composite port; spool keys are server-derived.
 * The service does not embed workspace or deployment quota budgets.
 */
export class UploadService {
  readonly stopTimeoutMs: number;
  private readonly storage: StoragePort;
  private readonly store: UploadJobStore;
  private readonly originId: string;
  private readonly maximumBytes: bigint;
  private readonly now: () => Date;
  private readonly heartbeatIntervalMs: number;
  private readonly receiptRetryMs: number;
  private readonly maxChunkBytes: number;
  private readonly operations = new Set<Operation>();
  private readonly background = new Set<Promise<void>>();
  private readonly pendingCancels = new Set<Promise<void>>();
  private stopping = false;

  constructor(
    storage: StoragePort,
    store: UploadJobStore,
    options: UploadServiceOptions,
  ) {
    this.storage = storage;
    this.store = store;
    this.originId = requiredUuid(options.originId, "ORIGIN_INVALID");
    if (
      typeof options.maximumBytes !== "bigint" ||
      options.maximumBytes < 1n ||
      options.maximumBytes > UPLOAD_BYTE_CEILING
    ) {
      throw new UploadClosedError("MAXIMUM_BYTES_INVALID");
    }
    this.maximumBytes = options.maximumBytes;
    this.now = options.now ?? (() => new Date());
    this.heartbeatIntervalMs = boundedMs(
      options.heartbeatIntervalMs,
      DEFAULT_HEARTBEAT_MS,
      "HEARTBEAT_INVALID",
    );
    this.stopTimeoutMs = boundedMs(
      options.stopTimeoutMs,
      DEFAULT_STOP_MS,
      "STOP_TIMEOUT_INVALID",
    );
    this.receiptRetryMs = boundedMs(
      options.receiptRetryMs,
      DEFAULT_RECEIPT_RETRY_MS,
      "RECEIPT_RETRY_INVALID",
    );
    this.maxChunkBytes = boundedMs(
      options.maxChunkBytes,
      DEFAULT_CHUNK_BYTES,
      "CHUNK_INVALID",
    );
  }

  accept(
    input: { body: ReadableStream<Uint8Array>; signal?: AbortSignal },
    context: TrustedUploadContext,
  ): Promise<ServerArchiveRef> {
    assertContext(context);
    if (this.stopping)
      return Promise.reject(new UploadClosedError("UPLOAD_STOPPING"));
    const controller = new AbortController();
    let detachParent = () => {};
    if (input.signal) {
      const onAbort = () => controller.abort(input.signal?.reason);
      if (input.signal.aborted) controller.abort(input.signal.reason);
      else {
        input.signal.addEventListener("abort", onAbort);
        detachParent = () =>
          input.signal?.removeEventListener("abort", onAbort);
      }
    }
    const operation: Operation = {
      controller,
      done: Promise.resolve().then(() => {
        throw new UploadClosedError("UPLOAD_NOT_STARTED");
      }),
      wakeups: new Set(),
      detachParent,
      limit: false,
      closed: false,
      receiptError: undefined,
      byteCap: this.maximumBytes,
      inputCancel: undefined,
    };
    void operation.done.catch(() => {});
    this.operations.add(operation);
    const done = Promise.resolve().then(() =>
      this.run(operation, input, context),
    );
    operation.done = done;
    void done.catch(() => {});
    return done;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const reason = new UploadClosedError("UPLOAD_STOPPING");
    for (const operation of this.operations) {
      if (!operation.controller.signal.aborted)
        operation.controller.abort(reason);
      for (const wake of [...operation.wakeups]) wake();
    }
    const started = Date.now();
    for (;;) {
      const pending = [
        ...[...this.operations].map((operation) => operation.done),
        ...this.pendingCancels,
        ...this.background,
      ];
      if (pending.length === 0) return;
      const remaining = this.stopTimeoutMs - (Date.now() - started);
      if (remaining <= 0) throw new UploadClosedError("STOP_TIMEOUT");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), remaining);
      });
      const winner = await Promise.race([
        Promise.allSettled(pending).then(() => "drained" as const),
        timeout,
      ]);
      if (timer) clearTimeout(timer);
      if (winner === "timeout") throw new UploadClosedError("STOP_TIMEOUT");
    }
  }

  private async run(
    operation: Operation,
    input: { body: ReadableStream<Uint8Array>; signal?: AbortSignal },
    context: TrustedUploadContext,
  ): Promise<ServerArchiveRef> {
    const signal = operation.controller.signal;
    try {
      const clock = this.now();
      if (!(clock instanceof Date) || Number.isNaN(clock.getTime())) {
        throw new UploadClosedError("CLOCK_INVALID");
      }
      if (signal.aborted || this.stopping) {
        await cancelUnlocked(input.body, signal.reason);
        throw this.closedError(operation);
      }
      const jobId = randomUUID();
      const writerId = randomUUID();
      const objectId = randomUUID();
      const requested: UploadBeginInput = {
        jobId,
        writerId,
        objectId,
        originId: this.originId,
        workspaceId: context.workspaceId,
        membershipId: context.membershipId,
        userId: context.userId,
        maximumBytes: this.maximumBytes,
      };
      let admission: UploadAdmission | undefined;
      try {
        admission = await this.store.begin(requested);
        assertAdmission(admission, requested);
      } catch (error) {
        if (admission) await this.terminalize(operation, admission);
        await cancelUnlocked(input.body, error);
        throw exposeStoreError(error);
      }
      operation.byteCap = admission.maximumBytes;
      if (signal.aborted || this.stopping) {
        await this.terminalize(operation, admission);
        await cancelUnlocked(input.body, signal.reason);
        throw this.closedError(operation);
      }
      this.track(this.heartbeatLoop(operation, admission));
      const measured = { bytes: 0n, hash: createHash("sha256") };
      let reader: ReadableStreamDefaultReader<Uint8Array>;
      try {
        reader = input.body.getReader();
      } catch (error) {
        await this.terminalize(operation, admission);
        throw new UploadClosedError("BODY_LOCKED", { cause: error });
      }
      const owned = this.boundedStream(operation, input.body, reader, measured);
      try {
        await this.storage.putStream(admission.objectKey, owned.stream, OCTET, {
          signal,
        });
      } catch (error) {
        owned.cancel(error);
        await this.terminalize(operation, admission);
        throw this.closedError(operation, error);
      }
      await this.persist(operation, () =>
        this.store.finishLocalWriter(admission),
      );
      if (measured.bytes === 0n) {
        await this.persist(operation, () =>
          this.store.enqueueCleanup(admission),
        );
        throw new UploadClosedError("EMPTY_ARCHIVE");
      }
      if (signal.aborted || this.stopping) {
        await this.persist(operation, () =>
          this.store.enqueueCleanup(admission),
        );
        throw this.closedError(operation);
      }
      const sha256 = measured.hash.digest("hex");
      try {
        await this.store.publish(admission, { sha256, bytes: measured.bytes });
      } catch (error) {
        await this.persist(operation, () =>
          this.store.enqueueCleanup(admission),
        );
        if (error instanceof DomainError) throw error;
        if (
          error instanceof UploadClosedError &&
          error.code === "PUBLISH_REFUSED"
        ) {
          throw error;
        }
        throw new UploadClosedError("PUBLISH_REFUSED", { cause: error });
      }
      if (signal.aborted || this.stopping) {
        await this.persist(operation, () =>
          this.store.enqueueCleanup(admission),
        );
        throw this.closedError(operation);
      }
      return {
        id: admission.objectId,
        sha256,
        compressed_bytes: measured.bytes.toString(10),
      };
    } finally {
      operation.detachParent();
      operation.closed = true;
      for (const wake of [...operation.wakeups]) wake();
      this.operations.delete(operation);
    }
  }

  /** Settled local I/O, or no I/O after admission: writer terminal, then cleanup. */
  private async terminalize(
    operation: Operation,
    admission: UploadAdmission,
  ): Promise<void> {
    await this.persist(operation, () =>
      this.store.finishLocalWriter(admission),
    );
    await this.persist(operation, () => this.store.enqueueCleanup(admission));
  }

  private async persist(
    operation: Operation,
    write: () => Promise<void>,
  ): Promise<void> {
    for (;;) {
      try {
        await write();
        return;
      } catch (error) {
        operation.receiptError = error;
        await this.delay(operation, this.receiptRetryMs);
      }
    }
  }

  private async heartbeatLoop(
    operation: Operation,
    admission: UploadAdmission,
  ): Promise<void> {
    while (
      !operation.closed &&
      !operation.controller.signal.aborted &&
      !this.stopping
    ) {
      await this.delay(operation, this.heartbeatIntervalMs);
      if (
        operation.closed ||
        operation.controller.signal.aborted ||
        this.stopping
      )
        return;
      try {
        await this.store.heartbeat(admission);
      } catch (error) {
        const closed =
          error instanceof UploadClosedError && error.code === "LEASE_LOST"
            ? error
            : new UploadClosedError("HEARTBEAT_FAILED", { cause: error });
        if (!operation.controller.signal.aborted)
          operation.controller.abort(closed);
        return;
      }
    }
  }

  private delay(operation: Operation, ms: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const finish = () => {
        clearTimeout(timer);
        operation.wakeups.delete(finish);
        resolve();
      };
      timer = setTimeout(finish, ms);
      operation.wakeups.add(finish);
    });
  }

  private track(work: Promise<void>): void {
    const tracked = work.then(
      () => undefined,
      () => undefined,
    );
    this.background.add(tracked);
    void tracked.finally(() => this.background.delete(tracked));
  }

  private cancelOwned(
    operation: Operation,
    reader: ReadableStreamDefaultReader<Uint8Array>,
    body: ReadableStream<Uint8Array>,
    reason: unknown,
  ): Promise<void> {
    if (operation.inputCancel) return operation.inputCancel;
    let finished!: () => void;
    const tracked = new Promise<void>((resolve) => {
      finished = resolve;
    });
    operation.inputCancel = tracked;
    this.pendingCancels.add(tracked);
    void (async () => {
      try {
        try {
          await reader.cancel(reason);
        } catch {
          try {
            reader.releaseLock();
          } catch {
            // The lock was already released. Fall through to the unlocked body.
          }
          if (!body.locked) await body.cancel(reason).catch(() => {});
        }
      } finally {
        this.pendingCancels.delete(tracked);
        finished();
      }
    })();
    return tracked;
  }

  private boundedStream(
    operation: Operation,
    body: ReadableStream<Uint8Array>,
    reader: ReadableStreamDefaultReader<Uint8Array>,
    measured: { bytes: bigint; hash: ReturnType<typeof createHash> },
  ): {
    stream: ReadableStream<Uint8Array>;
    cancel: (reason: unknown) => Promise<void>;
  } {
    const signal = operation.controller.signal;
    const cancel = (reason: unknown) =>
      this.cancelOwned(operation, reader, body, reason);
    let pending: Uint8Array | null = null;
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          try {
            if (!pending || offset >= pending.byteLength) {
              const next = await readOrAbort(reader, signal, cancel);
              if (next === "aborted") {
                controller.error(this.closedError(operation));
                return;
              }
              if (next.done) {
                controller.close();
                return;
              }
              pending = next.value;
              offset = 0;
              if (pending.byteLength === 0) return;
            }
            const end = Math.min(
              offset + this.maxChunkBytes,
              pending.byteLength,
            );
            const slice = pending.subarray(offset, end);
            offset = end;
            const nextBytes = measured.bytes + BigInt(slice.byteLength);
            if (nextBytes > operation.byteCap) {
              operation.limit = true;
              const error = new UploadClosedError("LIMIT_EXCEEDED");
              if (!signal.aborted) operation.controller.abort(error);
              controller.error(error);
              cancel(error);
              return;
            }
            measured.bytes = nextBytes;
            measured.hash.update(slice);
            const copy = new Uint8Array(slice.byteLength);
            copy.set(slice);
            controller.enqueue(copy);
          } catch (error) {
            controller.error(error);
            cancel(error);
          }
        },
        cancel,
      },
      { highWaterMark: 1 },
    );
    return { stream, cancel };
  }

  private closedError(
    operation: Operation,
    cause?: unknown,
  ): UploadClosedError {
    const reason = operation.controller.signal.reason;
    if (reason instanceof UploadClosedError) return reason;
    if (operation.limit)
      return new UploadClosedError("LIMIT_EXCEEDED", { cause });
    if (cause instanceof UploadClosedError) return cause;
    if (operation.controller.signal.aborted || this.stopping) {
      return new UploadClosedError(
        this.stopping ? "UPLOAD_STOPPING" : "UPLOAD_ABORTED",
        { cause },
      );
    }
    return new UploadClosedError("STORAGE_FAILED", { cause });
  }
}

function exposeStoreError(error: unknown): UploadClosedError | DomainError {
  if (error instanceof DomainError) return error;
  if (error instanceof UploadClosedError) return error;
  return new UploadClosedError("STORE_FAILED", { cause: error });
}

function assertContext(context: TrustedUploadContext): void {
  requiredUuid(context?.workspaceId, "WORKSPACE_INVALID");
  requiredUuid(context?.membershipId, "MEMBERSHIP_INVALID");
  if (
    typeof context?.userId !== "string" ||
    context.userId.length < 1 ||
    context.userId.length > 256 ||
    context.userId.includes("\0")
  ) {
    throw new UploadClosedError("USER_INVALID");
  }
}

function assertAdmission(
  admission: UploadAdmission,
  expected: UploadBeginInput,
): void {
  const selected = admission.maximumBytes;
  if (
    admission.jobId !== expected.jobId ||
    admission.writerId !== expected.writerId ||
    admission.objectId !== expected.objectId ||
    admission.originId !== expected.originId ||
    admission.workspaceId !== expected.workspaceId ||
    admission.membershipId !== expected.membershipId ||
    admission.userId !== expected.userId ||
    typeof selected !== "bigint" ||
    selected < 1n ||
    selected > expected.maximumBytes ||
    !Number.isInteger(admission.fence) ||
    admission.fence < 0 ||
    !UUID.test(admission.reservationId)
  ) {
    throw new UploadClosedError("ADMISSION_MISMATCH");
  }
  const key = `portability-spool/${expected.jobId}/${expected.objectId}`;
  if (admission.objectKey !== key)
    throw new UploadClosedError("SPOOL_KEY_REJECTED");
}

function requiredUuid(value: string, code: string): string {
  if (typeof value !== "string" || !UUID.test(value))
    throw new UploadClosedError(code);
  return value;
}

function boundedMs(
  value: number | undefined,
  fallback: number,
  code: string,
): number {
  const chosen = value === undefined ? fallback : value;
  if (!Number.isFinite(chosen) || chosen < 1 || chosen > fallback) {
    throw new UploadClosedError(code);
  }
  return chosen;
}

async function cancelUnlocked(
  body: ReadableStream<Uint8Array>,
  reason: unknown,
): Promise<void> {
  if (body.locked) return;
  await body.cancel(reason).catch(() => {});
}

async function readOrAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  cancelOwned: (reason: unknown) => Promise<void>,
): Promise<ReadableStreamReadResult<Uint8Array> | "aborted"> {
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<{ tag: "abort" }>((resolve) => {
    if (signal.aborted) {
      resolve({ tag: "abort" });
      return;
    }
    onAbort = () => resolve({ tag: "abort" });
    signal.addEventListener("abort", onAbort);
  });
  const read = reader.read().then(
    (value) => ({ tag: "read" as const, value }),
    (error: unknown) => ({ tag: "error" as const, error }),
  );
  try {
    const winner = await Promise.race([read, aborted]);
    if (winner.tag === "abort") {
      cancelOwned(signal.reason);
      return "aborted";
    }
    if (winner.tag === "error") throw winner.error;
    return winner.value;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
