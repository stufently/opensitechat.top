import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
  existsSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
const source = resolve(process.argv[2]),
  target = resolve(process.argv[3]);
if (
  !source.startsWith("/var/tmp/osc-load-gate.") ||
  !target.includes("/docs/acceptance/load-gate-")
)
  throw new Error("Use owned private artifacts and acceptance target");
const names = [
  "summary.json",
  "source-manifest.json",
  "docker-hostconfig.json",
  "ack.ndjson",
  "delivery.ndjson",
  "staff-delivery.ndjson",
  "queue-start.ndjson",
  "resources.ndjson",
  "faults.ndjson",
  "imports.ndjson",
  "fake-ai.ndjson",
  "stages.ndjson",
  "console.ndjson",
  "postgres-init.log",
  "postgres-runtime.log",
];
const files = names.filter((name) => existsSync(join(source, name)));
for (const name of files) {
  const contents = readFileSync(join(source, name), "utf8");
  if (/postgresql:\/\/|"(?:cookie|token|password|body)"\s*:/i.test(contents))
    throw new Error(`Unsafe artifact: ${name}`);
}
const summary = JSON.parse(readFileSync(join(source, "summary.json"), "utf8"));
const rows = readFileSync(join(source, "resources.ndjson"), "utf8")
  .trim()
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line));
if (rows.length < 2) throw new Error("Missing resource samples");
const first = rows[0],
  last = rows.at(-1);
const stat = (value, key) =>
  Number(
    Object.fromEntries(value.split("\n").map((line) => line.split(/\s+/)))[
      key
    ] ?? 0,
  );
const metrics = {
  sampled_cpu_average_cores:
    (stat(last.cpu_stat, "usage_usec") - stat(first.cpu_stat, "usage_usec")) /
    (1000 * (last.time - first.time)),
  sampled_ram_peak_bytes: Math.max(
    ...rows.map((row) => Number(row.memory_current)),
  ),
  connection_peak: Math.max(
    ...rows.map((row) =>
      row.connections.reduce((sum, item) => sum + item.connections, 0),
    ),
  ),
  cpu_throttled_delta_usec:
    stat(last.cpu_stat, "throttled_usec") -
    stat(first.cpu_stat, "throttled_usec"),
  first_database_io: first.db,
  last_database_io: last.db,
  first_cgroup_io: first.io_stat,
  last_cgroup_io: last.io_stat,
  last_sockets: last.sockets,
};
mkdirSync(target, { recursive: true, mode: 0o700 });
for (const name of [
  "summary.json",
  "source-manifest.json",
  "docker-hostconfig.json",
])
  copyFileSync(join(source, name), join(target, name));
copyFileSync(
  join(source, "../context/deploy/load/postgresql.conf"),
  join(target, "postgresql.conf"),
);
execFileSync(
  "tar",
  ["-czf", join(target, "raw-metrics.tar.gz"), "-C", source, ...files],
  { env: { ...process.env, TMPDIR: "/var/tmp" } },
);
metrics.archive_sha256 = createHash("sha256")
  .update(readFileSync(join(target, "raw-metrics.tar.gz")))
  .digest("hex");
writeFileSync(
  join(target, "resource-summary.json"),
  `${JSON.stringify(metrics, null, 2)}\n`,
  { mode: 0o600 },
);
writeFileSync(
  join(target, "report.md"),
  `Measured ${summary.profile} result: ${summary.pass ? "PASS" : "FAIL"}. ${summary.profile === "smoke" ? "Smoke is not the thirty-minute acceptance gate." : "Early transport/queue scope only; notification end-to-end acceptance remains pending task08."}\n\nSource commit: \`${summary.source.commit}\`; source-tree SHA256: \`${summary.source.source_tree_sha256}\`. Exact manifest, pinned images, PostgreSQL config, enforced Docker HostConfig, safe raw samples and resource summary are preserved beside this report.\n\n| Measurement | Result | Required |\n| --- | ---: | ---: |\n| ACK p95 | ${summary.ackP95} ms | <500 ms |\n| Authoritative delivery p95 | ${summary.deliveryP95} ms | <1000 ms |\n| Staff authoritative delivery p95 | ${summary.staffDeliveryP95} ms | <1000 ms |\n| Worst visitor/staff p95 | ${summary.worstDeliveryP95} ms | <1000 ms |\n| Actual domain consumer maximum start | ${summary.jobStartMax} ms | <5000 ms |\n| Scheduled / ACK / delivered | ${summary.scheduled} / ${summary.acknowledged} / ${summary.delivered} | All |\n| Missing committed / duplicate committed | ${summary.committedMissing} / ${summary.duplicateCommitted} | 0 / 0 |\n| Expected / delivered subscribed staff messages | ${summary.staffExpected} / ${summary.staffDelivered} | All matching ACK IDs |\n| Measured event consumers started | ${summary.queue_jobs_started} / ${summary.acknowledged} | All |\n\nOffered-load interval: ${summary.started_at}–${summary.offered_workload_ended_at}, exactly ${summary.duration_seconds} seconds at20messages/s. Finite catch-up/drain and durability verification finish at metrics cutoff ${summary.metrics_cutoff_at}; latency tails remain included against the original thresholds. Fixture:1000visitor+50staff sockets;100workspaces/100sites/1millionhistorical messages/50kpublished chunks;twoAPI processes. All components share one enforced4CPU8GiB cgroup with network disabled and no additional swap. Imports=${summary.imports}; delayed local fakeAI starts=${summary.fakeAI}; disruptions=${JSON.stringify(summary.disruptions)}. Failures=${JSON.stringify(summary.failures)}.\n\nProtocol: coalesced authoritative GET on WS ready/cursor and HTTP ACK, five-second disconnected fallback only, 2500 ms reconnect; latency starts at scheduled offered time. All 1000+50 sockets must recover within 30 seconds and remain fully ready at finish. Socket metrics=${JSON.stringify(summary.sockets)}. Queue metrics include only starts at or before finished_at; later raw shutdown entries are excluded. This changes HTTP traffic from the baseline's unconditional polling; the runs are not an unchanged-traffic comparison. Message rate, sockets, fixtures, resource budget, delays/imports, required disruptions and original thresholds remain fixed. Domain consumer start is measured, not SMTP/notification delivery. No inference/mail/ZIP/browser UI is exercised.\n`,
  { mode: 0o600 },
);
console.log(JSON.stringify({ report: target, pass: summary.pass, ...metrics }));
