import { expect, test } from "vitest";
import { startPortabilityWorker } from "../../apps/worker/src/handlers/portability.js";
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
test("worker skips maintenance, owns one tick, and stops its service", async () => {
  let blocked = true,
    calls = 0,
    stops = 0;
  const entered = gate(),
    release = gate();
  const worker = startPortabilityWorker(
    {
      async tick() {
        calls++;
        entered.resolve();
        await release.promise;
      },
      async stop() {
        stops++;
        release.resolve();
      },
    },
    () => blocked,
    { intervalMs: 5, stopTimeoutMs: 200 },
  );
  try {
    await pause(25);
    expect(calls).toBe(0);
    blocked = false;
    await Promise.race([entered.promise, pause(200)]);
    expect(calls).toBe(1);
    await pause(25);
    expect(calls).toBe(1);
    await worker.stop();
    expect(stops).toBe(1);
    await pause(25);
    expect(calls).toBe(1);
  } finally {
    release.resolve();
    await worker.stop();
  }
});
test("worker retains blocked callback ownership across stop timeout and later drain", async () => {
  const entered = gate(),
    release = gate();
  let calls = 0;
  const worker = startPortabilityWorker(
    {
      async tick() {
        calls++;
      },
      async stop() {},
    },
    async () => {
      entered.resolve();
      await release.promise;
      return false;
    },
    { intervalMs: 5, stopTimeoutMs: 20 },
  );
  try {
    await Promise.race([entered.promise, pause(200)]);
    await expect(worker.stop()).rejects.toMatchObject({
      code: "PORTABILITY_STOP_PENDING",
    });
    expect(calls).toBe(0);
    release.resolve();
    await worker.stop();
    expect(calls).toBe(0);
  } finally {
    release.resolve();
    await worker.stop();
  }
});
test("worker retries after a settled tick rejection without overlapping", async () => {
  let calls = 0;
  const second = gate();
  const worker = startPortabilityWorker(
    {
      async tick() {
        calls++;
        if (calls === 1) throw new Error("settled fixture failure");
        second.resolve();
      },
      async stop() {},
    },
    () => false,
    { intervalMs: 5, stopTimeoutMs: 100 },
  );
  try {
    await Promise.race([second.promise, pause(200)]);
    expect(calls).toBeGreaterThanOrEqual(2);
  } finally {
    await worker.stop();
  }
});
