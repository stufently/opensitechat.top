import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { Pool } from "pg";
import { WebSocket } from "ws";
import { migrate } from "../../packages/db/src/migrate.ts";
import { createConfig, privateDir } from "./config.mjs";
import { seed } from "./fixtures.mjs";
import { assess } from "./assessment.ts";
import { disconnectedFallback } from "./fallback.ts";
import { messageTiming } from "./timing.ts";
import { coalescedRead } from "./coalesced-read.ts";
import { replicaRead } from "./replica-read.ts";
const duration = Number(process.env.LOAD_SECONDS ?? 60),
  full = process.env.LOAD_PROFILE === "full";
const profiling = process.env.LOAD_DIAGNOSTICS === "1";
if (full && profiling)
  throw new Error("SQL profiling is diagnostic-only, not full acceptance");
if ((full && duration !== 1800) || (!full && (duration < 30 || duration > 180)))
  throw new Error("Use exact 1800s for full or 30..180s for smoke");
const record = (value) => {
  const entry = { time: Date.now(), ...value };
  appendFileSync("/reports/stages.ndjson", `${JSON.stringify(entry)}\n`);
  console.log(JSON.stringify(entry));
};
const raw = (file, value) =>
  appendFileSync(`/reports/${file}.ndjson`, `${JSON.stringify(value)}\n`);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const children = new Map(),
  sockets = [],
  inflight = new Set(),
  ledger = new Map(),
  ackMs = [],
  deliveryMs = [],
  staffDeliveryMs = [],
  staffConversations = new Set();
let root,
  started = 0,
  stopping = false,
  scheduled = 0,
  errors = 0,
  imports = 0,
  aiAccepted = 0,
  fixture,
  monitorTimer,
  workloadTimer,
  importTimer,
  aiTimer;
const disruptions = { api: false, worker: false, listen: false };
let socketRecoveryMs = null,
  socketRecoveryFailed = false,
  socketDegradedSince = 0,
  plannedSocketFault = false;
const socketMinima = {
  visitor: 1000,
  staff: 50,
  outsideFaultVisitor: 1000,
  outsideFaultStaff: 50,
};
function liveSocketCounts() {
  return {
    visitor: sockets.filter((x) => !x.staff && x.ready && x.ws.readyState === 1)
      .length,
    staff: sockets.filter((x) => x.staff && x.ready && x.ws.readyState === 1)
      .length,
  };
}
const bases = ["http://127.0.0.1:4000", "http://127.0.0.1:4001"];
const faultTimers = [];
async function startChild(role, port) {
  const name = role === "api" ? `api${port}` : "worker";
  const child = fork(
    "/app/tests/load/process.mjs",
    [role, String(port ?? "")],
    {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  children.set(name, child);
  child.once("exit", (code, signal) => {
    raw("faults", {
      time: Date.now(),
      kind: "process_exit",
      process: name,
      exit_code: code,
      signal,
    });
  });
  child.stderr.on("data", (data) => {
    appendFileSync(`${privateDir}/${name}-stderr.log`, data, { mode: 0o600 });
    raw("faults", { time: Date.now(), kind: "process_stderr", process: name });
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("Process startup timeout")),
      60000,
    );
    child.once("message", (message) => {
      raw("faults", {
        time: Date.now(),
        kind: "process_startup_message",
        process: name,
        ready: message?.ready === true,
      });
      clearTimeout(timeout);
      resolve();
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`Process startup exit ${code}`));
    });
  });
  return child;
}
async function fetchJSON(
  base,
  path,
  { method = "GET", headers = {}, body } = {},
) {
  const response = await fetch(base + path, {
    method,
    headers: {
      ...headers,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error("HTTP_FAILED");
    error.status = response.status;
    error.code = result.error?.code;
    throw error;
  }
  return result;
}
function transportCause(error) {
  const code = error?.cause?.code;
  if (
    [
      "ECONNREFUSED",
      "ECONNRESET",
      "UND_ERR_SOCKET",
      "UND_ERR_CONNECT_TIMEOUT",
      "UND_ERR_HEADERS_TIMEOUT",
      "UND_ERR_BODY_TIMEOUT",
    ].includes(code)
  )
    return code;
  if (error?.name === "TimeoutError") return "REQUEST_TIMEOUT";
  if (error?.name === "SyntaxError") return "NON_JSON_RESPONSE";
  return "other";
}
const visitorHeaders = (v) => ({
  origin: fixture.origin,
  authorization: `Bearer ${v.token}`,
});
const memberHeaders = (o) => ({ origin: fixture.origin, cookie: o.cookie });
function track(promise) {
  inflight.add(promise);
  promise.finally(() => inflight.delete(promise)).catch(() => {});
  return promise;
}
function catchUp(state) {
  state.read ??= coalescedRead(
    () => catchUpOnce(state),
    () => !stopping,
  );
  return state.read();
}
async function catchUpOnce(state) {
  if (stopping) return;
  try {
    const v = state.visitor,
      path = state.staff
        ? `/api/v1/workspaces/${v.workspaceId}/conversations/${v.conversationId}/events`
        : `/api/v1/widget/conversations/${v.conversationId}/events`;
    let more = true;
    while (more) {
      const { value: response, replica: servingReplica } = await replicaRead(
        state.httpReplica ?? state.replica,
        (replica) =>
          fetchJSON(bases[replica], `${path}?cursor=${state.cursor}`, {
            headers: state.staff
              ? memberHeaders(fixture.owners[v.ownerIndex])
              : visitorHeaders(v),
          }),
      );
      state.httpReplica = servingReplica;
      for (const event of response.items) {
        const message = event.payload?.message,
          entry = message ? ledger.get(message.client_message_id) : undefined;
        if (entry && !state.staff && !entry.delivery) {
          entry.delivery = Date.now();
          entry.deliveryMessageId = message.id;
          entry.deliveryEventId = event.id;
          const elapsed = messageTiming(
            entry.offeredAt,
            entry.actualSendAt,
            entry.delivery,
          ).latencyMs;
          deliveryMs.push(elapsed);
          raw("delivery", {
            time: entry.delivery,
            index: entry.index,
            event_id: event.id,
            message_id: message.id,
            delivery_ms: elapsed,
            method: "authoritative_http",
            replica: servingReplica,
          });
        }
        if (
          entry &&
          state.staff &&
          entry.staffExpected &&
          !entry.staffDelivery
        ) {
          entry.staffDelivery = Date.now();
          entry.staffDeliveryMessageId = message.id;
          entry.staffDeliveryEventId = event.id;
          const elapsed = messageTiming(
            entry.offeredAt,
            entry.actualSendAt,
            entry.staffDelivery,
          ).latencyMs;
          staffDeliveryMs.push(elapsed);
          raw("staff-delivery", {
            time: entry.staffDelivery,
            index: entry.index,
            event_id: event.id,
            message_id: message.id,
            delivery_ms: elapsed,
            method: "authoritative_http",
            replica: servingReplica,
          });
        }
      }
      state.cursor = response.next_cursor;
      more = response.has_more;
    }
  } catch (error) {
    raw("faults", {
      time: Date.now(),
      kind: "catchup_retry",
      staff: state.staff,
      status: error.status ?? 0,
      code: error.code ?? "TRANSPORT",
      transport_cause: transportCause(error),
    });
  }
}
async function openSocket(state) {
  if (stopping) return;
  let ticket;
  if (!state.staff) {
    try {
      ticket = (
        await fetchJSON(bases[state.replica], "/api/v1/widget/ws-ticket", {
          method: "POST",
          headers: {
            origin: fixture.origin,
            authorization: `Bearer ${state.visitor.token}`,
          },
          body: {},
        })
      ).ticket;
    } catch (error) {
      if (!stopping) {
        raw("faults", {
          time: Date.now(),
          kind: "ticket_retry",
          status: error.status ?? 0,
          code: error.code ?? "TRANSPORT",
          transport_cause: transportCause(error),
        });
        state.fallback.start();
        setTimeout(() => openSocket(state).catch(() => {}), 2500);
      }
      throw error;
    }
  }
  if (stopping) return;
  const ws = new WebSocket(
    `${bases[state.replica].replace("http:", "ws:")}/api/v1/realtime`,
    {
      headers: {
        origin: fixture.origin,
        ...(state.staff
          ? { cookie: fixture.owners[state.visitor.ownerIndex].cookie }
          : {}),
      },
    },
  );
  state.ws = ws;
  ws.on("error", () => {});
  ws.on("close", (code, reason) => {
    raw("faults", {
      time: Date.now(),
      kind: "socket_closed",
      staff: state.staff,
      close_code: code,
      close_reason: [
        "Access revoked",
        "Authentication required",
        "Invalid command or credentials",
        "Maintenance",
        "Invalid origin",
        "Slow connection",
      ].includes(reason.toString())
        ? reason.toString()
        : "other",
    });
    state.ready = false;
    if (!stopping) {
      state.fallback.start();
      setTimeout(() => openSocket(state).catch(() => {}), 2500);
    }
  });
  ws.on("message", (data) => {
    let packet;
    try {
      packet = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (packet.type === "ready") {
      state.ready = true;
      state.fallback.stop();
      void catchUp(state);
    }
    if (packet.type === "cursor") void catchUp(state);
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("Socket open timeout")),
      20000,
    );
    ws.once("open", () => {
      clearTimeout(timeout);
      resolve();
    });
    ws.once("error", () => {
      clearTimeout(timeout);
      reject(new Error("Socket transport"));
    });
  });
  const v = state.visitor;
  ws.send(
    JSON.stringify({
      type: "authenticate",
      conversation_id: v.conversationId,
      ...(state.staff ? { workspace_id: v.workspaceId } : { ticket }),
    }),
  );
}
async function sendMessage(index, target) {
  const v = fixture.visitors[index % fixture.visitors.length],
    clientId = randomUUID(),
    offeredAt = started + index * 50,
    actualSendAt = Date.now(),
    entry = {
      index,
      offeredAt,
      actualSendAt,
      staffExpected: staffConversations.has(v.conversationId),
    };
  ledger.set(clientId, entry);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const replica = (target + attempt) % 2,
        result = await fetchJSON(
          bases[replica],
          `/api/v1/widget/conversations/${v.conversationId}/messages`,
          {
            method: "POST",
            headers: visitorHeaders(v),
            body: {
              client_message_id: clientId,
              body: `Support hours question ${index} `.padEnd(256, "x"),
              attachment_ids: [],
            },
          },
        );
      entry.messageId = result.message.id;
      entry.eventId = result.event.id;
      entry.ack = Date.now();
      const timing = messageTiming(offeredAt, actualSendAt, entry.ack);
      ackMs.push(timing.latencyMs);
      raw("ack", {
        time: entry.ack,
        index,
        client_message_id: clientId,
        message_id: entry.messageId,
        event_id: entry.eventId,
        offered_at: offeredAt,
        actual_send_at: actualSendAt,
        ack_ms: timing.latencyMs,
        scheduled_lag_ms: timing.scheduleLagMs,
        request_ms: timing.requestMs,
        attempts: attempt + 1,
        replica,
      });
      void catchUp(v.socketState);
      return;
    } catch (error) {
      raw("faults", {
        time: Date.now(),
        kind: "send_retry",
        index,
        attempt: attempt + 1,
        status: error.status ?? 0,
        code: error.code ?? "TRANSPORT",
        transport_cause: transportCause(error),
      });
      await delay(100);
    }
  }
  errors++;
  raw("faults", { time: Date.now(), kind: "send_failed", index });
}
function cgroup(name) {
  try {
    return readFileSync(`/sys/fs/cgroup/${name}`, "utf8").trim();
  } catch {
    return "unavailable";
  }
}
async function sample() {
  try {
    const connections = (
      await root.query(
        "SELECT usename,state,count(*)::int connections FROM pg_stat_activity GROUP BY usename,state",
      )
    ).rows;
    const db = (
      await root.query(
        "SELECT blks_read,blks_hit,temp_files,temp_bytes,deadlocks,blk_read_time,blk_write_time FROM pg_stat_database WHERE datname='osc_load'",
      )
    ).rows[0];
    const queue = (
      await root.query(
        "SELECT state,count(*)::int jobs FROM pgboss.job GROUP BY state",
      )
    ).rows;
    const socketsLive = liveSocketCounts();
    socketMinima.visitor = Math.min(socketMinima.visitor, socketsLive.visitor);
    socketMinima.staff = Math.min(socketMinima.staff, socketsLive.staff);
    if (!plannedSocketFault) {
      socketMinima.outsideFaultVisitor = Math.min(
        socketMinima.outsideFaultVisitor,
        socketsLive.visitor,
      );
      socketMinima.outsideFaultStaff = Math.min(
        socketMinima.outsideFaultStaff,
        socketsLive.staff,
      );
    }
    if (socketsLive.visitor < 1000 || socketsLive.staff < 50) {
      socketDegradedSince ||= Date.now();
      if (Date.now() - socketDegradedSince > 30000) socketRecoveryFailed = true;
    } else socketDegradedSince = 0;
    raw("resources", {
      time: Date.now(),
      cpu_stat: cgroup("cpu.stat"),
      cpu_max: cgroup("cpu.max"),
      memory_current: cgroup("memory.current"),
      memory_max: cgroup("memory.max"),
      memory_events: cgroup("memory.events"),
      io_stat: cgroup("io.stat"),
      connections,
      db,
      queue,
      process_cpu: readdirSync("/proc")
        .filter((pid) => /^\d+$/.test(pid))
        .flatMap((pid) => {
          try {
            const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
            const end = stat.lastIndexOf(")");
            const fields = stat.slice(end + 2).split(" ");
            return [
              {
                pid: Number(pid),
                name: stat.slice(stat.indexOf("(") + 1, end),
                cpu_ticks: Number(fields[11]) + Number(fields[12]),
              },
            ];
          } catch {
            return [];
          }
        }),
      sockets: socketsLive,
      planned_socket_fault: plannedSocketFault,
      scheduled,
      acknowledged: ackMs.length,
      delivered: deliveryMs.length,
      imports,
      aiAccepted,
    });
  } catch (error) {
    raw("faults", {
      time: Date.now(),
      kind: "sampling_failed",
      code: error.code ?? "TRANSPORT",
    });
  }
}
async function restart(role, port) {
  const faultStart = Date.now();
  if (role === "api") plannedSocketFault = true;
  record({ stage: "fault_start", fault: role, port });
  const key = role === "api" ? `api${port}` : "worker",
    child = children.get(key);
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  await delay(2000);
  await startChild(role, port);
  if (role === "api") {
    while (Date.now() - faultStart <= 30000) {
      const live = liveSocketCounts();
      if (live.visitor === 1000 && live.staff === 50) {
        socketRecoveryMs = Date.now() - faultStart;
        break;
      }
      await delay(250);
    }
    plannedSocketFault = false;
    if (socketRecoveryMs === null) {
      socketRecoveryFailed = true;
      throw new Error("Socket recovery exceeded 30 seconds");
    }
  }
  disruptions[role] = true;
  record({
    stage: "fault_recovered",
    fault: role,
    port,
    ...(role === "api"
      ? { socket_recovery_ms: socketRecoveryMs, sockets: liveSocketCounts() }
      : {}),
  });
}
async function disconnectListeners() {
  record({ stage: "fault_start", fault: "listen" });
  const ids = (
    await root.query(
      "SELECT pid FROM pg_stat_activity WHERE usename='osc_realtime' AND query='LISTEN osc_realtime; LISTEN osc_ephemeral'",
    )
  ).rows.map((x) => x.pid);
  if (ids.length !== 2)
    throw new Error("Expected two isolated LISTEN connections");
  for (const pid of ids)
    await root.query("SELECT pg_terminate_backend($1)", [pid]);
  for (let count = 0; count < 20; count++) {
    await delay(1000);
    const current = (
      await root.query(
        "SELECT pid FROM pg_stat_activity WHERE usename='osc_realtime' AND query='LISTEN osc_realtime; LISTEN osc_ephemeral'",
      )
    ).rows.map((x) => x.pid);
    if (current.length === 2 && current.every((id) => !ids.includes(id))) {
      disruptions.listen = true;
      record({ stage: "fault_recovered", fault: "listen", connections: 2 });
      return;
    }
  }
  throw new Error("LISTEN did not reconnect");
}
try {
  const c = createConfig();
  root = new Pool({ connectionString: c.migrationUrl, max: 2 });
  record({
    stage: "migrations",
    source: JSON.parse(
      readFileSync("/app/deploy/load/source-manifest.json", "utf8"),
    ),
  });
  await migrate(c.migrationUrl, [
    c.tenantUrl,
    c.authUrl,
    c.jobUrl,
    c.realtimeUrl,
  ]);
  if (profiling) await root.query("CREATE EXTENSION pg_stat_statements");
  fixture = await seed(c, record);
  fixture.origin = c.widgetUrl;
  record({
    stage: "fixtures_ready",
    counts: fixture.counts,
    roles: fixture.roles,
  });
  await startChild("api", 4000);
  await startChild("api", 4001);
  await startChild("worker");
  let loginIndex = 0;
  for (const owner of fixture.owners) {
    let response;
    for (let attempt = 0; attempt < 30; attempt++) {
      response = await fetch(
        `${bases[loginIndex % 2]}/api/auth/sign-in/email`,
        {
          method: "POST",
          headers: { origin: c.publicUrl, "content-type": "application/json" },
          body: JSON.stringify({
            email: owner.email,
            password: owner.password,
          }),
        },
      );
      if (response.ok) break;
      const failure = await response.json().catch(() => ({}));
      record({
        stage: "fixture_login_retry",
        status: response.status,
        code: failure.code ?? failure.error?.code ?? "AUTH",
      });
      if (response.status !== 429)
        throw new Error(
          `Staff fixture HTTP login failed status=${response.status} code=${failure.code ?? "AUTH"}`,
        );
      await delay(
        Math.max(
          1000,
          Number(response.headers.get("retry-after") ?? 10) * 1000,
        ),
      );
    }
    if (!response?.ok)
      throw new Error("Staff fixture HTTP login retries exhausted");
    owner.cookie = response.headers
      .getSetCookie()
      .map((x) => x.split(";")[0])
      .join("; ");
    if (!owner.cookie) throw new Error("Staff cookie missing");
    delete owner.email;
    delete owner.password;
    loginIndex++;
    if (loginIndex % 10 === 0)
      record({ stage: "fixture_logins", completed: loginIndex });
  }
  // Open in bounded batches without permitting the five-second auth deadline to hide an overload.
  for (let offset = 0; offset < 1050; offset += 25) {
    const batch = [];
    for (let i = offset; i < Math.min(1050, offset + 25); i++) {
      const staff = i >= 1000,
        v = fixture.visitors[staff ? (i - 1000) * 10 : i],
        state = {
          visitor: v,
          staff,
          replica: i % 2,
          cursor: v.cursor,
          ready: false,
        };
      state.fallback = disconnectedFallback(
        () => catchUp(state),
        () => state.ready,
        () => !stopping,
        staff ? 500 : 5000,
      );
      sockets.push(state);
      if (staff) staffConversations.add(v.conversationId);
      else v.socketState = state;
      batch.push(openSocket(state));
    }
    await Promise.all(batch);
    await delay(50);
  }
  for (let n = 0; n < 60 && sockets.some((x) => !x.ready); n++)
    await delay(250);
  const initialVisitor = sockets.filter((x) => !x.staff && x.ready).length,
    initialStaff = sockets.filter((x) => x.staff && x.ready).length;
  record({
    stage: "initial_socket_profile",
    visitor: initialVisitor,
    staff: initialStaff,
  });
  if (initialVisitor !== 1000 || initialStaff !== 50)
    throw new Error("Authenticated socket profile was not reached");
  if (profiling) await root.query("SELECT pg_stat_statements_reset()");
  started = Date.now();
  record({
    stage: "measurement_started",
    profile: full ? "full" : "smoke",
    duration_seconds: duration,
    visitor_sockets: initialVisitor,
    staff_sockets: initialStaff,
    offered_messages_per_second: 20,
    queue_handler: "actual domain consumer; no notification/SMTP handler",
  });
  monitorTimer = setInterval(() => void sample(), 5000);
  await sample();
  const total = duration * 20;
  workloadTimer = setInterval(() => {
    const due = Math.min(total, Math.floor((Date.now() - started) / 50) + 1);
    while (scheduled < due) {
      const index = scheduled++;
      track(sendMessage(index, 1 - (index % 2)));
    }
    if (scheduled === total) clearInterval(workloadTimer);
  }, 10);
  let importIndex = 0,
    aiIndex = 0,
    importBusy = false,
    aiBusy = false;
  importTimer = setInterval(() => {
    if (importBusy) return;
    importBusy = true;
    const owner = fixture.owners[importIndex++ % 100];
    track(
      fetchJSON(
        bases[1],
        `/api/v1/workspaces/${owner.workspaceId}/sites/${owner.siteId}/knowledge/${owner.sourceId}`,
        {
          method: "PATCH",
          headers: memberHeaders(owner),
          body: {
            title: "Concurrent support import",
            body: `Support hours imported corpus ${importIndex}. `
              .repeat(4000)
              .slice(0, 100000),
            published: true,
            expected_version: owner.sourceVersion,
          },
        },
      )
        .then((result) => {
          owner.sourceVersion = result.version;
          imports++;
          raw("imports", {
            time: Date.now(),
            index: importIndex,
            chunks: Math.ceil(100000 / 3800),
          });
        })
        .catch((error) =>
          raw("faults", {
            time: Date.now(),
            kind: "import_failed",
            status: error.status ?? 0,
            code: error.code ?? "TRANSPORT",
          }),
        )
        .finally(() => {
          importBusy = false;
        }),
    );
  }, 1000);
  aiTimer = setInterval(() => {
    if (aiBusy) return;
    aiBusy = true;
    const v = fixture.visitors[(aiIndex++ * 7) % 1000],
      owner = fixture.owners[v.ownerIndex];
    track(
      fetchJSON(
        bases[aiIndex % 2],
        `/api/v1/workspaces/${v.workspaceId}/conversations/${v.conversationId}/copilot`,
        {
          method: "POST",
          headers: memberHeaders(owner),
          body: { request_key: randomUUID() },
        },
      )
        .then(() => {
          aiAccepted++;
        })
        .catch((error) =>
          raw("faults", {
            time: Date.now(),
            kind: "ai_request_failed",
            status: error.status ?? 0,
            code: error.code ?? "TRANSPORT",
          }),
        )
        .finally(() => {
          aiBusy = false;
        }),
    );
  }, 2000);
  faultTimers.push(
    setTimeout(
      () =>
        track(restart("api", 4000)).catch((error) => {
          errors++;
          raw("faults", {
            time: Date.now(),
            kind: "fault_error",
            fault: "api",
            diagnostic:
              error.message === "Socket recovery exceeded 30 seconds"
                ? "socket_recovery_timeout"
                : "process_restart_failed",
          });
        }),
      (duration * 1000) / 3,
    ),
    setTimeout(
      () =>
        track(restart("worker")).catch(() => {
          errors++;
        }),
      (duration * 1000) / 2,
    ),
    setTimeout(
      () =>
        track(disconnectListeners()).catch((error) => {
          errors++;
          raw("faults", {
            time: Date.now(),
            kind: "fault_error",
            fault: "listen",
            diagnostic:
              error.message === "Expected two isolated LISTEN connections"
                ? "listener_count_mismatch"
                : "listener_reconnect_failed",
          });
        }),
      (duration * 1000 * 2) / 3,
    ),
  );
  const progress = setInterval(
    () =>
      record({
        stage: "progress",
        elapsed_seconds: Math.floor((Date.now() - started) / 1000),
        scheduled,
        acknowledged: ackMs.length,
        delivered: deliveryMs.length,
        imports,
        aiAccepted,
      }),
    30000,
  );
  faultTimers.push(progress);
  await delay(duration * 1000);
  clearInterval(workloadTimer);
  clearInterval(importTimer);
  clearInterval(aiTimer);
  await Promise.allSettled([...inflight]);
  // Final catch-up is still real authenticated HTTP. Allow finite recovery, report tail delay honestly.
  const staffExpected = [...ledger.values()].filter(
    (x) => x.ack && x.staffExpected,
  ).length;
  for (
    let n = 0;
    n < 12 &&
    (deliveryMs.length < ackMs.length ||
      staffDeliveryMs.length < staffExpected);
    n++
  ) {
    await Promise.all(sockets.map((state) => catchUp(state)));
    await delay(1000);
  }
  // Allow the strict five-second queue-start deadline to elapse for the last ACK.
  // Raw lags are still assessed against <5000ms; late jobs do not gain a larger threshold.
  await delay(5000);
  await sample();
  const committed = (
    await root.query(
      "SELECT client_message_id,count(*)::int count,min(id::text) AS message_id FROM messages WHERE client_message_id=ANY($1::uuid[])GROUP BY client_message_id",
      [[...ledger.keys()]],
    )
  ).rows;
  const countById = new Map(committed.map((x) => [x.client_message_id, x]));
  let committedMissing = 0,
    duplicateCommitted = 0;
  for (const [id, entry] of ledger)
    if (entry.ack) {
      if (
        !countById.has(id) ||
        countById.get(id).message_id !== entry.messageId ||
        (entry.deliveryMessageId &&
          entry.deliveryMessageId !== entry.messageId) ||
        (entry.staffDeliveryMessageId &&
          entry.staffDeliveryMessageId !== entry.messageId) ||
        (entry.deliveryEventId && entry.deliveryEventId !== entry.eventId) ||
        (entry.staffDeliveryEventId &&
          entry.staffDeliveryEventId !== entry.eventId)
      )
        committedMissing++;
      if ((countById.get(id)?.count ?? 0) > 1) duplicateCommitted++;
    }
  const metricsCutoff = Date.now();
  const queueRows = existsSync("/reports/queue-start.ndjson")
    ? readFileSync("/reports/queue-start.ndjson", "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((x) => JSON.parse(x))
        .filter((x) => x.time <= metricsCutoff)
    : [];
  const measuredEvents = new Set(
      [...ledger.values()].map((x) => x.eventId).filter(Boolean),
    ),
    jobRows = queueRows.filter((x) => measuredEvents.has(x.event_id)),
    queueStarted = new Set(jobRows.map((x) => x.event_id)).size;
  const fakeAI = existsSync("/reports/fake-ai.ndjson")
    ? readFileSync("/reports/fake-ai.ndjson", "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((x) => JSON.parse(x))
        .filter((x) => x.stage === "started").length
    : 0;
  const input = {
    full,
    durationSeconds: duration,
    scheduled,
    acknowledged: ackMs.length,
    delivered: [...ledger.values()].filter((x) => x.ack && x.delivery).length,
    staffExpected,
    staffDelivered: [...ledger.values()].filter(
      (x) => x.ack && x.staffExpected && x.staffDelivery,
    ).length,
    staffDeliveryMs,
    committedMissing,
    duplicateCommitted,
    ackMs,
    deliveryMs,
    jobStartMs: jobRows.map((x) => x.lag_ms),
    errors,
    finalVisitorSockets: liveSocketCounts().visitor,
    finalStaffSockets: liveSocketCounts().staff,
    socketRecoveryMs,
    socketRecoveryFailed,
    visitorSockets: initialVisitor,
    staffSockets: initialStaff,
    fixtures: fixture.counts,
    disruptions,
    imports,
    fakeAI,
  };
  const result = assess(input),
    backlog = (
      await root.query(
        "SELECT state,count(*)::int count FROM pgboss.job GROUP BY state",
      )
    ).rows;
  // Starting a few jobs is insufficient; require every measured committed event to start by the drain cutoff.
  if (queueStarted < ackMs.length) {
    result.pass = false;
    result.failures.push("queue_backlog_at_drain");
  }
  if (profiling) {
    const statements = (
      await root.query(
        "SELECT r.rolname AS role,s.queryid::text,s.calls::text,s.plans::text,s.total_plan_time,s.total_exec_time,s.mean_plan_time,s.mean_exec_time,s.rows::text,s.shared_blks_hit::text,s.shared_blks_read::text,s.query FROM pg_stat_statements s JOIN pg_roles r ON r.oid=s.userid WHERE r.rolname IN ('osc_tenant','osc_auth','osc_realtime','osc_privacy','osc_job') AND s.query ~* '^\\s*(SELECT|WITH|INSERT|UPDATE|DELETE)' ORDER BY s.total_plan_time+s.total_exec_time DESC LIMIT 120",
      )
    ).rows;
    writeFileSync(
      "/reports/sql-profile.json",
      JSON.stringify(
        {
          scope:
            "diagnostic SQL planning/execution after startup; includes finite catch-up; not acceptance",
          statements,
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
  }
  const summary = {
    sql_profiling: profiling,
    ...result,
    profile: full ? "full" : "smoke",
    source: JSON.parse(
      readFileSync("/app/deploy/load/source-manifest.json", "utf8"),
    ),
    started_at: new Date(started).toISOString(),
    finished_at: new Date(metricsCutoff).toISOString(),
    metrics_cutoff_at: new Date(metricsCutoff).toISOString(),
    offered_workload_ended_at: new Date(
      started + duration * 1000,
    ).toISOString(),
    duration_seconds: duration,
    scheduled,
    acknowledged: ackMs.length,
    delivered: input.delivered,
    staffExpected,
    staffDelivered: input.staffDelivered,
    sockets: {
      ...socketMinima,
      recovery_ms: socketRecoveryMs,
      recovery_failed: socketRecoveryFailed,
      final: liveSocketCounts(),
    },
    errors,
    committedMissing,
    duplicateCommitted,
    queue_jobs_started: queueStarted,
    queue_backlog: backlog,
    imports,
    fakeAI,
    aiAccepted,
    disruptions,
    fixture: fixture.counts,
    resource_budget: {
      cpu_max: cgroup("cpu.max"),
      memory_max: cgroup("memory.max"),
      network: "none",
      processes: "PostgreSQL17 +2API +worker +generator in one cgroup",
    },
    limits: [
      "Domain queue handler measures start; notification/SMTP handler is not implemented",
      "No inference, mail, ZIP ingestion or external service exercised",
      "Imports are authenticated published knowledge replacements through implemented API",
    ],
  };
  writeFileSync("/reports/summary.json", JSON.stringify(summary, null, 2), {
    mode: 0o600,
  });
  record({
    stage: "measurement_finished",
    pass: result.pass,
    failures: result.failures,
    ack_p95: result.ackP95,
    delivery_p95: result.deliveryP95,
    job_start_max: result.jobStartMax,
    acknowledged: ackMs.length,
    delivered: input.delivered,
  });
  process.exitCode = result.pass ? 0 : 2;
} catch (error) {
  raw("fatal", {
    time: Date.now(),
    kind: "benchmark_failed",
    code: error.code ?? "BENCHMARK",
    message: error.message?.replace(/postgresql:\/\/\S+/g, "[redacted]"),
  });
  record({ stage: "fatal", code: error.code ?? "BENCHMARK" });
  process.exitCode = 3;
} finally {
  stopping = true;
  for (const state of sockets) state.fallback.stop();
  clearInterval(monitorTimer);
  clearInterval(workloadTimer);
  clearInterval(importTimer);
  clearInterval(aiTimer);
  for (const timer of faultTimers) {
    clearTimeout(timer);
    clearInterval(timer);
  }
  for (const state of sockets) state.ws?.terminate();
  for (const child of children.values())
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      const exited = new Promise((resolve) => child.once("exit", resolve));
      await Promise.race([exited, delay(10000)]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  await root?.end();
}
