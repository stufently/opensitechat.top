import type { Pool } from "pg";
import type { PrivacyService } from "../../../../packages/domain/src/privacy/deletion.js";
import type { RetentionService } from "../../../../packages/domain/src/privacy/retention.js";

const STOP_DRAIN_MS = 15_000;

export function startPrivacyWorker(
  privacy: PrivacyService,
  retention: RetentionService,
  jobs: Pool,
  blocked: () => boolean | Promise<boolean>,
) {
  let pending: Promise<void> | undefined;
  let closed = false;
  let stopPromise: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (closed || pending) return;
    pending = (async () => {
      if (closed) return;
      if (await blocked()) return;
      if (closed) return;
      await privacy.tick(jobs);
      if (closed) return;
      await retention.tick(jobs);
    })()
      .catch(() => {
        console.error("Privacy tick failed");
      })
      .finally(() => {
        pending = undefined;
      });
  }, 500);
  return {
    stop() {
      stopPromise ??= (async () => {
        closed = true;
        clearInterval(timer);
        const current = pending;
        if (!current) return;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await new Promise<void>((resolve, reject) => {
            const finish = () => {
              if (timeout !== undefined) clearTimeout(timeout);
              resolve();
            };
            timeout = setTimeout(() => {
              const error = new Error("Privacy worker stop timed out");
              error.name = "TimeoutError";
              reject(error);
            }, STOP_DRAIN_MS);
            current.then(finish, finish);
          });
        } finally {
          if (timeout !== undefined) clearTimeout(timeout);
        }
      })();
      return stopPromise;
    },
  };
}
