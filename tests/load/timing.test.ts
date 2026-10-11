import { expect, test } from "vitest";
import { messageTiming } from "./timing.js";
test("generator stalls remain included in offered-message latency and are separately observable", () => {
  const result = messageTiming(1000, 1450, 1550);
  expect(result.latencyMs).toBe(550);
  expect(result.scheduleLagMs).toBe(450);
  expect(result.requestMs).toBe(100);
});
