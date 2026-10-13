import { afterEach, expect, test, vi } from "vitest";
import { startPrivacyWorker } from "../apps/worker/src/handlers/privacy.js";

type Tick = () => Promise<void>;

afterEach(() => {
  vi.useRealTimers();
});

function worker(options: {
  privacyTick: Tick;
  retentionTick: Tick;
  blocked?: () => boolean | Promise<boolean>;
}) {
  return startPrivacyWorker(
    { tick: options.privacyTick } as never,
    { tick: options.retentionTick } as never,
    {} as never,
    options.blocked ?? (async () => false),
  );
}

async function armInterval(): Promise<void> {
  await vi.advanceTimersByTimeAsync(500);
}

test("a never-settling tick rejects stop at 15s with the same promise", async () => {
  vi.useFakeTimers();
  let privacyTicks = 0;
  let retentionTicks = 0;
  const started = worker({
    privacyTick: () => {
      privacyTicks += 1;
      return new Promise<void>(() => {});
    },
    retentionTick: async () => {
      retentionTicks += 1;
    },
  });
  await armInterval();
  expect(privacyTicks).toBe(1);

  const stop = started.stop();
  expect(started.stop()).toBe(stop);
  const stopped = expect(stop).rejects.toMatchObject({ name: "TimeoutError" });
  await vi.advanceTimersByTimeAsync(14_999);
  let settled = false;
  void stop.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await Promise.resolve();
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await stopped;
  expect(retentionTicks).toBe(0);

  await vi.advanceTimersByTimeAsync(10_000);
  expect(privacyTicks).toBe(1);
  expect(retentionTicks).toBe(0);
});

test("stop closes the scheduler before retention and drains a finishing tick", async () => {
  vi.useFakeTimers();
  let privacyTicks = 0;
  let retentionTicks = 0;
  let releaseTick: (() => void) | undefined;
  const started = worker({
    privacyTick: () => {
      privacyTicks += 1;
      return new Promise<void>((resolve) => {
        releaseTick = resolve;
      });
    },
    retentionTick: async () => {
      retentionTicks += 1;
    },
  });
  await armInterval();
  expect(privacyTicks).toBe(1);
  expect(retentionTicks).toBe(0);

  const stop = started.stop();
  expect(started.stop()).toBe(stop);
  releaseTick?.();
  await stop;
  expect(retentionTicks).toBe(0);

  await vi.advanceTimersByTimeAsync(5_000);
  expect(privacyTicks).toBe(1);
  expect(retentionTicks).toBe(0);
});

test("a never-settling blocked callback times out before either stage", async () => {
  vi.useFakeTimers();
  let privacyTicks = 0;
  let retentionTicks = 0;
  const started = worker({
    blocked: () => new Promise<boolean>(() => {}),
    privacyTick: async () => {
      privacyTicks += 1;
    },
    retentionTick: async () => {
      retentionTicks += 1;
    },
  });
  await armInterval();
  expect(privacyTicks).toBe(0);

  const stop = started.stop();
  expect(started.stop()).toBe(stop);
  const stopped = expect(stop).rejects.toMatchObject({ name: "TimeoutError" });
  await vi.advanceTimersByTimeAsync(15_000);
  await stopped;
  expect(privacyTicks).toBe(0);
  expect(retentionTicks).toBe(0);

  await vi.advanceTimersByTimeAsync(5_000);
  expect(privacyTicks).toBe(0);
  expect(retentionTicks).toBe(0);
});

test("a rejected tick is a confirmed drain and does not reach retention", async () => {
  vi.useFakeTimers();
  let privacyTicks = 0;
  let retentionTicks = 0;
  let rejectTick: ((reason: unknown) => void) | undefined;
  const started = worker({
    privacyTick: () => {
      privacyTicks += 1;
      return new Promise<void>((_resolve, reject) => {
        rejectTick = reject;
      });
    },
    retentionTick: async () => {
      retentionTicks += 1;
    },
  });
  await armInterval();
  expect(privacyTicks).toBe(1);

  const stop = started.stop();
  expect(started.stop()).toBe(stop);
  rejectTick?.(new Error("tick rejected"));
  await stop;
  expect(retentionTicks).toBe(0);

  await vi.advanceTimersByTimeAsync(5_000);
  expect(privacyTicks).toBe(1);
  expect(retentionTicks).toBe(0);
});
