import { DomainError } from "../../../../packages/contracts/src/common.js";

const DEFAULT_INTERVAL_MS = 500;
const DEFAULT_STOP_TIMEOUT_MS = 15_000;

function boundedMs(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1)
    return fallback;
  return Math.min(Math.trunc(value), fallback);
}

export function startPortabilityWorker(
  service: { tick(): Promise<void>; stop(): Promise<void> },
  blocked: () => boolean | Promise<boolean>,
  options?: { intervalMs?: number; stopTimeoutMs?: number },
): { stop(): Promise<void> } {
  const intervalMs = boundedMs(options?.intervalMs, DEFAULT_INTERVAL_MS);
  const stopTimeoutMs = boundedMs(
    options?.stopTimeoutMs,
    DEFAULT_STOP_TIMEOUT_MS,
  );
  let closed = false;
  let pending: Promise<void> | undefined;
  let drain: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (closed || pending) return;
    const run = (async () => {
      let skip = true;
      try {
        skip = await blocked();
      } catch {
        console.error("Portability tick failed");
        skip = true;
      }
      if (closed || skip) return;
      try {
        await service.tick();
      } catch {
        console.error("Portability tick failed");
      }
    })();
    const observed = run.finally(() => {
      if (pending === observed) pending = undefined;
    });
    pending = observed;
  }, intervalMs);

  const finishDrain = async (): Promise<void> => {
    const current = pending;
    const settled = Promise.allSettled([
      current ?? Promise.resolve(),
      Promise.resolve().then(() => service.stop()),
    ]);
    let finished = false;
    const done = settled.then((results) => {
      finished = true;
      return results;
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"timeout">((resolve) => {
      timeout = setTimeout(() => resolve("timeout"), stopTimeoutMs);
    });
    try {
      const winner = await Promise.race([
        done.then(() => "done" as const),
        expired,
      ]);
      if (winner === "timeout" && !finished) {
        await Promise.race([done, Promise.resolve()]);
        if (!finished) throw new DomainError(503, "PORTABILITY_STOP_PENDING");
      }
      const results = await done;
      const serviceResult = results[1];
      if (serviceResult?.status === "rejected") {
        const reason: unknown = serviceResult.reason;
        if (reason instanceof Error) throw reason;
        throw new DomainError(503, "PORTABILITY_STOP_PENDING");
      }
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  };

  return {
    stop() {
      closed = true;
      clearInterval(timer);
      if (drain) return drain;
      const attempt = finishDrain().then(
        () => undefined,
        (error: unknown) => {
          if (drain === attempt) drain = undefined;
          throw error;
        },
      );
      drain = attempt;
      return attempt;
    },
  };
}
