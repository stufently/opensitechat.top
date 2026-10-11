import { expect, test } from "vitest";
import { assess } from "./assessment.js";
test("gate fails when acknowledged messages lack authoritative delivery even if measured latency is fast", () => {
  const result = assess({
    full: true,
    durationSeconds: 1800,
    scheduled: 36000,
    acknowledged: 36000,
    delivered: 35999,
    staffExpected: 1800,
    staffDelivered: 1800,
    staffDeliveryMs: Array(1800).fill(20),
    committedMissing: 0,
    duplicateCommitted: 0,
    ackMs: Array(36000).fill(10),
    deliveryMs: Array(35999).fill(20),
    jobStartMs: [100],
    errors: 0,
    finalVisitorSockets: 1000,
    finalStaffSockets: 50,
    socketRecoveryMs: 2500,
    socketRecoveryFailed: false,
    visitorSockets: 1000,
    staffSockets: 50,
    fixtures: { workspaces: 100, sites: 100, messages: 1000000, chunks: 50000 },
    disruptions: { api: true, worker: true, listen: true },
    imports: 1,
    fakeAI: 1,
  });
  expect(result.pass).toBe(false);
  expect(result.failures).toContain("incomplete_authoritative_delivery");
});
test("short smoke cannot claim the full thirty-minute gate and exact threshold equality fails", () => {
  const result = assess({
    full: false,
    durationSeconds: 60,
    scheduled: 1200,
    acknowledged: 1200,
    delivered: 1200,
    staffExpected: 1800,
    staffDelivered: 1800,
    staffDeliveryMs: Array(1800).fill(20),
    committedMissing: 0,
    duplicateCommitted: 0,
    ackMs: Array(1200).fill(500),
    deliveryMs: Array(1200).fill(1000),
    jobStartMs: [5000],
    errors: 0,
    finalVisitorSockets: 1000,
    finalStaffSockets: 50,
    socketRecoveryMs: 2500,
    socketRecoveryFailed: false,
    visitorSockets: 1000,
    staffSockets: 50,
    fixtures: { workspaces: 100, sites: 100, messages: 1000000, chunks: 50000 },
    disruptions: { api: true, worker: true, listen: true },
    imports: 1,
    fakeAI: 1,
  });
  expect(result.fullGate).toBe(false);
  expect(result.pass).toBe(false);
  expect(result.failures).toEqual(
    expect.arrayContaining([
      "ack_p95_threshold",
      "delivery_p95_threshold",
      "queue_start_threshold",
    ]),
  );
});
test("a full transport profile passes only with every original threshold and every disruption/workload present", () => {
  const input = {
    full: true,
    durationSeconds: 1800,
    scheduled: 36000,
    acknowledged: 36000,
    delivered: 36000,
    staffExpected: 1800,
    staffDelivered: 1800,
    staffDeliveryMs: Array(1800).fill(20),
    committedMissing: 0,
    duplicateCommitted: 0,
    ackMs: Array(36000).fill(499),
    deliveryMs: Array(36000).fill(999),
    jobStartMs: [4999],
    errors: 0,
    finalVisitorSockets: 1000,
    finalStaffSockets: 50,
    socketRecoveryMs: 2500,
    socketRecoveryFailed: false,
    visitorSockets: 1000,
    staffSockets: 50,
    fixtures: { workspaces: 100, sites: 100, messages: 1000000, chunks: 50000 },
    disruptions: { api: true, worker: true, listen: true },
    imports: 1,
    fakeAI: 1,
  };
  expect(assess(input).pass).toBe(true);
  expect(assess({ ...input, finalVisitorSockets: 999 }).failures).toContain(
    "socket_profile_not_restored",
  );
  expect(assess({ ...input, socketRecoveryMs: 30001 }).failures).toContain(
    "socket_recovery_bound",
  );
  expect(assess({ ...input, socketRecoveryFailed: true }).failures).toContain(
    "socket_recovery_bound",
  );
  expect(
    assess({
      ...input,
      staffDelivered: 1799,
      staffDeliveryMs: Array(1799).fill(20),
    }).failures,
  ).toContain("incomplete_staff_delivery");
  expect(
    assess({ ...input, staffDeliveryMs: Array(1800).fill(1000) }).failures,
  ).toContain("staff_delivery_p95_threshold");
  expect(assess({ ...input, staffDeliveryMs: [20] }).failures).toContain(
    "incomplete_latency_samples",
  );
  expect(assess({ ...input, ackMs: [1] }).failures).toContain(
    "incomplete_latency_samples",
  );
  expect(assess({ ...input, deliveryMs: [1] }).failures).toContain(
    "incomplete_latency_samples",
  );
  expect(assess({ ...input, durationSeconds: 1799 }).pass).toBe(false);
  expect(assess({ ...input, fakeAI: 0 }).failures).toContain(
    "missing_concurrent_workload",
  );
  expect(
    assess({ ...input, disruptions: { ...input.disruptions, listen: false } })
      .failures,
  ).toContain("missing_disruption");
});
