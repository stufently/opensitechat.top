export type GateInput = {
  full: boolean;
  durationSeconds: number;
  scheduled: number;
  acknowledged: number;
  delivered: number;
  staffExpected: number;
  staffDelivered: number;
  staffDeliveryMs: number[];
  committedMissing: number;
  duplicateCommitted: number;
  ackMs: number[];
  deliveryMs: number[];
  jobStartMs: number[];
  errors: number;
  finalVisitorSockets: number;
  finalStaffSockets: number;
  socketRecoveryMs: number | null;
  socketRecoveryFailed: boolean;
  visitorSockets: number;
  staffSockets: number;
  fixtures: {
    workspaces: number;
    sites: number;
    messages: number;
    chunks: number;
  };
  disruptions: { api: boolean; worker: boolean; listen: boolean };
  imports: number;
  fakeAI: number;
};
export function percentile(values: number[], quantile: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * quantile) - 1] ?? null;
}
export function assess(input: GateInput) {
  const failures: string[] = [],
    ackP95 = percentile(input.ackMs, 0.95),
    deliveryP95 = percentile(input.deliveryMs, 0.95),
    staffDeliveryP95 = percentile(input.staffDeliveryMs, 0.95),
    jobStartMax = input.jobStartMs.length
      ? Math.max(...input.jobStartMs)
      : null;
  if (ackP95 === null || ackP95 >= 500) failures.push("ack_p95_threshold");
  if (deliveryP95 === null || deliveryP95 >= 1000)
    failures.push("delivery_p95_threshold");
  if (staffDeliveryP95 === null || staffDeliveryP95 >= 1000)
    failures.push("staff_delivery_p95_threshold");
  if (!input.staffExpected || input.staffDelivered !== input.staffExpected)
    failures.push("incomplete_staff_delivery");
  if (jobStartMax === null || jobStartMax >= 5000)
    failures.push("queue_start_threshold");
  if (
    input.scheduled !== Math.round(input.durationSeconds * 20) ||
    input.acknowledged !== input.scheduled ||
    input.errors
  )
    failures.push("offered_load_not_completed");
  if (
    input.ackMs.length !== input.acknowledged ||
    input.deliveryMs.length !== input.delivered ||
    input.staffDeliveryMs.length !== input.staffDelivered
  )
    failures.push("incomplete_latency_samples");
  if (input.delivered !== input.acknowledged)
    failures.push("incomplete_authoritative_delivery");
  if (input.committedMissing || input.duplicateCommitted)
    failures.push("committed_message_durability");
  if (input.finalVisitorSockets < 1000 || input.finalStaffSockets < 50)
    failures.push("socket_profile_not_restored");
  if (
    input.socketRecoveryMs === null ||
    input.socketRecoveryMs > 30000 ||
    input.socketRecoveryFailed
  )
    failures.push("socket_recovery_bound");
  if (input.visitorSockets < 1000 || input.staffSockets < 50)
    failures.push("socket_profile");
  if (
    input.fixtures.workspaces < 100 ||
    input.fixtures.sites < 100 ||
    input.fixtures.messages < 1000000 ||
    input.fixtures.chunks < 50000
  )
    failures.push("fixture_profile");
  if (
    !input.disruptions.api ||
    !input.disruptions.worker ||
    !input.disruptions.listen
  )
    failures.push("missing_disruption");
  if (!input.imports || !input.fakeAI)
    failures.push("missing_concurrent_workload");
  if (input.full && input.durationSeconds < 1800)
    failures.push("full_duration");
  return {
    pass: failures.length === 0,
    fullGate: input.full && input.durationSeconds >= 1800,
    failures,
    ackP95,
    deliveryP95,
    staffDeliveryP95,
    worstDeliveryP95:
      deliveryP95 === null || staffDeliveryP95 === null
        ? null
        : Math.max(deliveryP95, staffDeliveryP95),
    jobStartMax,
    queueMeasure:
      "actual pg-boss domain consumer start; no SMTP notification handler exists",
  };
}
