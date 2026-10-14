import { Readable } from "node:stream";
import { DomainError } from "../../../packages/contracts/src/common.js";
import type { StoragePort } from "../../../packages/domain/src/ports/storage.js";
import type {
  PortabilityActor,
  PortabilityDownload,
  PortabilityService,
} from "../../../packages/adapters/src/portability/portability-service.js";

const CHUNK_BYTES = 64 * 1024;
const STOP_BUDGET_MS = 5000;

type ReaderHandle = { abort: () => void };

/**
 * Bytes leave StoragePort only after each fresh service.download agrees.
 * The storage read is never held inside the tenant transaction that
 * produced the proof. Stop cancels every reader; the deadline only decides
 * whether those cancellations finished.
 */
export class PortabilityDownloads {
  private readonly lifecycles = new Set<Promise<unknown>>();
  private readonly readers = new Set<ReaderHandle>();
  private stopping = false;
  private readonly stopErrors: unknown[] = [];
  private stopTask: Promise<void> | undefined;

  constructor(
    private readonly service: PortabilityService,
    private readonly storage: StoragePort,
  ) {}

  open(
    actor: PortabilityActor,
    id: string,
    signal?: AbortSignal,
    authorize?: () => Promise<void>,
  ): Promise<{ proof: PortabilityDownload; stream: Readable }> {
    return this.own(this.openOwned(actor, id, signal, authorize));
  }

  private async openOwned(
    actor: PortabilityActor,
    id: string,
    signal?: AbortSignal,
    authorize?: () => Promise<void>,
  ): Promise<{ proof: PortabilityDownload; stream: Readable }> {
    if (this.stopping) throw new DomainError(503, "PORTABILITY_UNAVAILABLE");
    const scope = {
      workspaceId: actor.workspaceId,
      membershipId: actor.membershipId,
      userId: actor.userId,
    };
    let proof: PortabilityDownload;
    try {
      if (authorize) await this.capture(authorize());
      proof = await this.capture(this.service.download(scope, id));
      if (this.stopping || signal?.aborted)
        throw new DomainError(503, "PORTABILITY_UNAVAILABLE");
    } catch (error) {
      throw this.openError(error);
    }
    const controller = new AbortController();
    const onParent = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener("abort", onParent);
    }
    const handle: ReaderHandle = { abort: () => controller.abort() };
    this.readers.add(handle);
    let web: ReadableStream<Uint8Array>;
    try {
      web = await this.capture(
        this.storage.open(proof.objectKey, { signal: controller.signal }),
      );
      if (this.stopping || controller.signal.aborted) {
        await this.capture(web.cancel(controller.signal.reason));
        throw new DomainError(503, "PORTABILITY_UNAVAILABLE");
      }
    } catch (error) {
      signal?.removeEventListener("abort", onParent);
      this.readers.delete(handle);
      throw this.openError(error);
    }
    const reader = web.getReader();
    let settle = () => {};
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.own(done);
    let buffer: Uint8Array | null = null;
    let offset = 0;
    let pulling = false;
    let finished = false;
    const finish = (): Promise<void> => {
      if (finished) return Promise.resolve();
      finished = true;
      signal?.removeEventListener("abort", onParent);
      controller.signal.removeEventListener("abort", onController);
      this.readers.delete(handle);
      const cancel = this.own(
        reader.cancel(controller.signal.reason).catch((error: unknown) => {
          if (this.expectedAbort(error, controller.signal)) return;
          if (this.stopping) this.stopErrors.push(error);
          throw error;
        }),
      );
      return cancel.finally(settle);
    };
    const stream = new Readable({
      highWaterMark: CHUNK_BYTES,
      read: () => {
        void this.own(pump());
      },
      destroy: (error, callback) => {
        void finish().then(
          () => callback(error ?? null),
          (failure: unknown) => callback(error ?? this.openError(failure)),
        );
      },
    });
    const onController = () => {
      if (!stream.destroyed) stream.destroy();
    };
    if (controller.signal.aborted) onController();
    else controller.signal.addEventListener("abort", onController);

    const pump = async () => {
      if (pulling) return;
      pulling = true;
      try {
        while (!stream.destroyed && !controller.signal.aborted) {
          if (buffer === null || offset >= buffer.byteLength) {
            const next = await this.capture(reader.read());
            if (next.done) {
              stream.push(null);
              return;
            }
            buffer = next.value;
            offset = 0;
            if (buffer.byteLength === 0) continue;
          }
          if (authorize) await this.capture(authorize());
          const current = await this.capture(this.service.download(scope, id));
          if (!this.sameProof(proof, current))
            throw new DomainError(503, "PORTABILITY_UNAVAILABLE");
          if (stream.destroyed || controller.signal.aborted || this.stopping)
            return;
          const end = Math.min(offset + CHUNK_BYTES, buffer.byteLength);
          const piece = Buffer.from(buffer.subarray(offset, end));
          offset = end;
          if (offset >= buffer.byteLength) buffer = null;
          if (!stream.push(piece)) return;
        }
        if (controller.signal.aborted && !stream.destroyed) stream.destroy();
      } catch (error) {
        if (stream.destroyed) return;
        if (this.expectedAbort(error, controller.signal)) {
          stream.destroy();
          return;
        }
        stream.destroy(
          error instanceof DomainError
            ? error
            : new DomainError(503, "PORTABILITY_UNAVAILABLE"),
        );
      } finally {
        pulling = false;
      }
    };

    return { proof, stream };
  }

  async stop(): Promise<void> {
    if (this.stopTask) return this.stopTask;
    this.stopping = true;
    const attempt = this.awaitStop().catch((error: unknown) => {
      if (this.stopTask === attempt) this.stopTask = undefined;
      throw error;
    });
    this.stopTask = attempt;
    return attempt;
  }

  private async awaitStop(): Promise<void> {
    for (const reader of this.readers) reader.abort();
    const deadline = Date.now() + STOP_BUDGET_MS;
    while (this.lifecycles.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        throw new DomainError(503, "PORTABILITY_STOP_PENDING");
      const pending = [...this.lifecycles];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = Promise.all(
        pending.map((task) =>
          task.then(
            () => undefined,
            () => undefined,
          ),
        ),
      );
      const winner = await Promise.race([
        settled.then(() => "done" as const),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), remaining);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (winner === "timeout")
        throw new DomainError(503, "PORTABILITY_STOP_PENDING");
    }
    if (this.stopErrors.length > 0)
      throw this.openError(this.stopErrors.shift());
  }

  private own<T>(task: Promise<T>): Promise<T> {
    const tracked = task.finally(() => {
      this.lifecycles.delete(tracked);
    });
    this.lifecycles.add(tracked);
    return tracked;
  }

  private async capture<T>(task: Promise<T>): Promise<T> {
    return this.own(task);
  }

  private openError(error: unknown): DomainError {
    if (error instanceof DomainError) return error;
    return new DomainError(503, "PORTABILITY_UNAVAILABLE");
  }

  private sameProof(left: PortabilityDownload, right: PortabilityDownload) {
    return (
      left.objectKey === right.objectKey &&
      left.sha256 === right.sha256 &&
      left.fence === right.fence &&
      left.bytes === right.bytes
    );
  }

  private expectedAbort(error: unknown, signal: AbortSignal) {
    if (!signal.aborted) return false;
    if (error == null) return true;
    return (
      typeof error === "object" &&
      (error as { name?: string }).name === "AbortError"
    );
  }
}
