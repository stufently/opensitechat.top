import { afterEach, expect, test, vi } from "vitest";
import { disconnectedFallback } from "./fallback.js";
afterEach(() => vi.useRealTimers());
test("operator fallback polls after500ms and recovery cancels pending work", async () => {
  vi.useFakeTimers();
  let ready = false,
    reads = 0;
  const fallback = disconnectedFallback(
    async () => {
      reads++;
    },
    () => ready,
    () => true,
    500,
  );
  fallback.start();
  await vi.advanceTimersByTimeAsync(499);
  expect(reads).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(reads).toBe(1);
  ready = true;
  fallback.stop();
  await vi.advanceTimersByTimeAsync(1000);
  expect(reads).toBe(1);
});
test("disconnect waits five seconds and recovery cancels the disconnected fallback", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(3000);
  let connected = false,
    reads = 0;
  const fallback = disconnectedFallback(
    async () => {
      reads++;
    },
    () => connected,
  );
  fallback.start();
  expect(reads).toBe(0);
  await vi.advanceTimersByTimeAsync(4999);
  expect(reads).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(reads).toBe(1);
  connected = true;
  fallback.stop();
  await vi.advanceTimersByTimeAsync(10000);
  expect(reads).toBe(1);
});
test("the next disconnected poll starts five seconds after the previous read finishes", async () => {
  vi.useFakeTimers();
  let reads = 0;
  const fallback = disconnectedFallback(
    async () => {
      reads++;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    },
    () => false,
  );
  fallback.start();
  await vi.advanceTimersByTimeAsync(10000);
  expect(reads).toBe(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(reads).toBe(2);
  fallback.stop();
});
