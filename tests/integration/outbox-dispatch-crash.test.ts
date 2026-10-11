import { beforeAll, afterAll, test, expect, vi } from "vitest";
import type { PgBoss } from "pg-boss";
import { Pool, escapeIdentifier } from "pg";
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { migrate } from "../../packages/db/src/migrate.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { createAuth } from "../../apps/api/src/plugins/auth.js";
import {
  OutboxDispatcher,
  enqueueEvent,
} from "../../packages/adapters/src/queue/outbox.js";
const base = testConfig(),
  database = `osc_crash_${randomUUID().replaceAll("-", "")}`,
  admin = new Pool({ connectionString: base.migrationUrl });
function change(dsn: string) {
  const url = new URL(dsn);
  url.pathname = `/${database}`;
  return url.href;
}
const c = {
  ...base,
  migrationUrl: change(base.migrationUrl),
  tenantUrl: change(base.tenantUrl),
  authUrl: change(base.authUrl),
  jobUrl: change(base.jobUrl),
  realtimeUrl: change(base.realtimeUrl),
};
let tenant: Pool, jobs: Pool, auth: Pool, root: Pool;
const children = new Set<ChildProcess>(),
  dispatchers = new Set<OutboxDispatcher>();
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${escapeIdentifier(database)}`);
  await migrate(c.migrationUrl, [
    c.tenantUrl,
    c.authUrl,
    c.jobUrl,
    c.realtimeUrl,
  ]);
  tenant = new Pool({ connectionString: c.tenantUrl });
  jobs = new Pool({ connectionString: c.jobUrl });
  auth = new Pool({ connectionString: c.authUrl });
  root = new Pool({ connectionString: c.migrationUrl });
  await root.query(
    "CREATE TABLE test_crash_effects(workspace_id uuid NOT NULL,event_id uuid PRIMARY KEY);ALTER TABLE test_crash_effects ENABLE ROW LEVEL SECURITY;ALTER TABLE test_crash_effects FORCE ROW LEVEL SECURITY;CREATE POLICY effect_tenant ON test_crash_effects TO osc_tenant USING(workspace_id=tenant_id())WITH CHECK(workspace_id=tenant_id());GRANT SELECT,INSERT ON test_crash_effects TO osc_tenant",
  );
});
afterAll(async () => {
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
    }
  for (const dispatcher of dispatchers) await dispatcher.stop();
  await Promise.all([tenant?.end(), jobs?.end(), auth?.end(), root?.end()]);
  await admin.query(`DROP DATABASE ${escapeIdentifier(database)}`);
  await admin.end();
});
async function fixture(count = 20) {
  const result = await createAuth(auth, c).api.signUpEmail({
    body: {
      email: `crash-${randomUUID()}@example.test`,
      password: "Strong-crash-password!42",
      name: "Crash",
    },
  });
  const workspace = (
    await auth.query("SELECT create_workspace($1,$2,$3)AS id", [
      result.user.id,
      "Crash",
      "selfhosted",
    ])
  ).rows[0].id;
  const eventIds: string[] = [],
    created = Date.now();
  await withTenant(tenant, workspace, async (tx) => {
    for (let i = 0; i < count; i++)
      eventIds.push(
        await enqueueEvent(tx, {
          type: "test.crash",
          aggregate_id: randomUUID(),
        }),
      );
  });
  return { workspace, eventIds, created };
}
async function pausedChild(mode: "claim" | "enqueue" | "consumer" | "effect") {
  const child = fork("tests/fixtures/outbox-crash-child.ts", [], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  children.add(child);
  const paused = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Child SQL pause timed out")),
      10000,
    );
    child.once("message", (message: any) => {
      clearTimeout(timer);
      if (message.paused === mode) resolve();
      else reject(new Error("Unexpected child response"));
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("Child exited before pause"));
    });
  });
  child.send({ config: c, mode });
  await paused;
  return child;
}
async function kill(child: ChildProcess) {
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
}
async function worker() {
  const dispatcher = new OutboxDispatcher(tenant, jobs, c.jobUrl);
  dispatchers.add(dispatcher);
  await dispatcher.start();
  return dispatcher;
}
async function stop(dispatcher: OutboxDispatcher) {
  await dispatcher.stop();
  dispatchers.delete(dispatcher);
}
test("SIGKILL after actual claim before first enqueue recovers twenty events under five seconds with one receipt/effect", async () => {
  const f = await fixture(),
    child = await pausedChild("claim");
  await kill(child);
  const claimState = await jobs.query(
    "SELECT state FROM outbox_index WHERE event_id=ANY($1::uuid[])",
    [f.eventIds],
  );
  await delay(2000);
  const dispatcher = await worker(),
    started: number[] = [],
    effects = new Map<string, number>();
  await dispatcher.consume(async (tx, event) => {
    if (f.eventIds.includes(event.id)) {
      await tx.query(
        "INSERT INTO test_crash_effects(workspace_id,event_id)VALUES($1,$2)",
        [f.workspace, event.id],
      );
      started.push(Date.now() - f.created);
      effects.set(event.id, (effects.get(event.id) ?? 0) + 1);
    }
  });
  await dispatcher.dispatchBatch(100);
  while (started.length < 20 && Date.now() - f.created < 4800) await delay(20);
  expect(
    started,
    `persisted claim states after kill: ${claimState.rows.map((x) => x.state).join(",")}`,
  ).toHaveLength(20);
  expect(Math.max(...started)).toBeLessThan(5000);
  await stop(dispatcher);
  expect([...effects.values()]).toEqual(Array(20).fill(1));
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query("SELECT count(*)FROM event_consumptions"),
        )
      ).rows[0].count,
    ),
  ).toBe(20);
});

test("concurrent dispatchers enqueue one durable job and one effect/receipt per event", async () => {
  const f = await fixture(40),
    a = await worker(),
    b = await worker();
  await Promise.all([a.dispatchBatch(20), b.dispatchBatch(20)]);
  const states = await jobs.query(
    "SELECT state,fence,attempts FROM outbox_index WHERE event_id=ANY($1::uuid[])",
    [f.eventIds],
  );
  expect(states.rows).toHaveLength(40);
  expect(
    states.rows.every(
      (row) => row.state === "done" && row.fence === 1 && row.attempts === 1,
    ),
  ).toBe(true);
  expect(
    Number(
      (
        await jobs.query(
          "SELECT count(*)FROM pgboss.job WHERE data->>'event_id'=ANY($1::text[])",
          [f.eventIds],
        )
      ).rows[0].count,
    ),
  ).toBe(40);
  await a.consume(async (tx, event) => {
    await tx.query(
      "INSERT INTO test_crash_effects(workspace_id,event_id)VALUES($1,$2)",
      [event.workspace_id, event.id],
    );
  });
  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    const effects = await withTenant(tenant, f.workspace, (tx) =>
      tx.query("SELECT count(*)FROM test_crash_effects"),
    );
    if (Number(effects.rows[0].count) === 40) break;
    await delay(20);
  }
  await stop(a);
  await stop(b);
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query("SELECT count(*)FROM test_crash_effects"),
        )
      ).rows[0].count,
    ),
  ).toBe(40);
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query(
            "SELECT count(*)FROM event_consumptions WHERE consumer='domain'",
          ),
        )
      ).rows[0].count,
    ),
  ).toBe(40);
  expect(
    (
      await withTenant(tenant, f.workspace, (tx) =>
        tx.query("SELECT state,attempts FROM outbox_events"),
      )
    ).rows.every((row) => row.state === "done" && row.attempts === 1),
  ).toBe(true);
});

test("SIGKILL after the actual durable enqueue rolls back job, claim and canonical ACK together", async () => {
  const f = await fixture(),
    child = await pausedChild("enqueue");
  await kill(child);
  expect(
    Number(
      (
        await jobs.query(
          "SELECT count(*)FROM pgboss.job WHERE data->>'event_id'=ANY($1::text[])",
          [f.eventIds],
        )
      ).rows[0].count,
    ),
  ).toBe(0);
  expect(
    (
      await jobs.query(
        "SELECT state,fence,attempts FROM outbox_index WHERE event_id=ANY($1::uuid[])",
        [f.eventIds],
      )
    ).rows.every(
      (x) => x.state === "pending" && x.fence === 0 && x.attempts === 0,
    ),
  ).toBe(true);
  expect(
    (
      await withTenant(tenant, f.workspace, (tx) =>
        tx.query("SELECT state,attempts FROM outbox_events"),
      )
    ).rows.every((x) => x.state === "pending" && x.attempts === 0),
  ).toBe(true);
  const dispatcher = await worker();
  await dispatcher.dispatchBatch(100);
  await dispatcher.consume(async (tx, event) => {
    await tx.query(
      "INSERT INTO test_crash_effects(workspace_id,event_id)VALUES($1,$2)",
      [event.workspace_id, event.id],
    );
  });
  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    if (
      Number(
        (
          await withTenant(tenant, f.workspace, (tx) =>
            tx.query("SELECT count(*)FROM event_consumptions"),
          )
        ).rows[0].count,
      ) === 20
    )
      break;
    await delay(20);
  }
  await stop(dispatcher);
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query("SELECT count(*)FROM test_crash_effects"),
        )
      ).rows[0].count,
    ),
  ).toBe(20);
});

test("job ACK rejects stale fences, restores context, and grants no payload access", async () => {
  const f = await fixture(1),
    client = await jobs.connect(),
    prior = randomUUID();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.workspace_id',$1,true)", [
      prior,
    ]);
    await client.query(
      "UPDATE outbox_index SET state='leased',fence=1,lease_until=now()+interval'30seconds' WHERE event_id=$1",
      [f.eventIds[0]],
    );
    expect(
      (
        await client.query("SELECT acknowledge_outbox_job($1,0) AS ok", [
          f.eventIds[0],
        ])
      ).rows[0].ok,
    ).toBe(false);
    expect(
      (
        await client.query("SELECT acknowledge_outbox_job($1,1) AS ok", [
          f.eventIds[0],
        ])
      ).rows[0].ok,
    ).toBe(true);
    expect(
      (
        await client.query(
          "SELECT current_setting('app.workspace_id')AS context",
        )
      ).rows[0].context,
    ).toBe(prior);
    expect(
      (
        await client.query("SELECT acknowledge_outbox_job($1,1) AS ok", [
          f.eventIds[0],
        ])
      ).rows[0].ok,
    ).toBe(false);
    await client.query("ROLLBACK");
  } finally {
    client.release();
  }
  expect(
    (
      await jobs.query(
        "SELECT has_table_privilege(current_user,'outbox_events','SELECT')AS payload_read,has_table_privilege(current_user,'outbox_events','UPDATE')AS payload_update,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user",
      )
    ).rows[0],
  ).toEqual({
    payload_read: false,
    payload_update: false,
    rolsuper: false,
    rolbypassrls: false,
  });
  await expect(
    withTenant(tenant, f.workspace, (tx) =>
      tx.query("SELECT acknowledge_outbox_job($1,1)", [f.eventIds[0]]),
    ),
  ).rejects.toMatchObject({ code: "42501" });
  // Remove this deliberately rolled-back test fixture's pending index from later dispatch work.
  await withTenant(tenant, f.workspace, (tx) =>
    tx.query("UPDATE outbox_events SET state='done'"),
  );
});

test("false canonical ACK rolls back the entire enqueue transaction", async () => {
  const f = await fixture(1),
    wrongWorkspace = randomUUID(),
    dispatcher = await worker();
  await jobs.query(
    "UPDATE outbox_index SET workspace_id=$1 WHERE event_id=$2",
    [wrongWorkspace, f.eventIds[0]],
  );
  await expect(dispatcher.dispatchBatch(100)).rejects.toThrow(
    "Outbox acknowledgement rejected",
  );
  expect(
    Number(
      (
        await jobs.query(
          "SELECT count(*)FROM pgboss.job WHERE data->>'event_id'=$1",
          [f.eventIds[0]],
        )
      ).rows[0].count,
    ),
  ).toBe(0);
  expect(
    (
      await withTenant(tenant, f.workspace, (tx) =>
        tx.query("SELECT state,attempts FROM outbox_events"),
      )
    ).rows[0],
  ).toEqual({ state: "pending", attempts: 0 });
  expect(
    (
      await jobs.query(
        "SELECT state,fence,attempts FROM outbox_index WHERE event_id=$1",
        [f.eventIds[0]],
      )
    ).rows[0],
  ).toEqual({ state: "pending", fence: 0, attempts: 0 });
  await jobs.query(
    "UPDATE outbox_index SET workspace_id=$1 WHERE event_id=$2",
    [f.workspace, f.eventIds[0]],
  );
  await stop(dispatcher);
  await withTenant(tenant, f.workspace, (tx) =>
    tx.query("UPDATE outbox_events SET state='done'"),
  );
});

test("SIGKILL during an active one-job queue claim recovers twenty effects and receipts within five seconds", async () => {
  const f = await fixture(),
    dispatcher = await worker();
  await dispatcher.dispatchBatch(100);
  await stop(dispatcher);
  const child = await pausedChild("consumer");
  await kill(child);
  const queue = (
    await jobs.query(
      "SELECT state,expire_seconds,retry_count FROM pgboss.job WHERE data->>'event_id'=ANY($1::text[])",
      [f.eventIds],
    )
  ).rows;
  await delay(2000);
  const replacement = await worker(),
    effects: number[] = [],
    restarted = Date.now();
  await replacement.consume(async (tx, event) => {
    if (!f.eventIds.includes(event.id)) return;
    await tx.query(
      "INSERT INTO test_crash_effects(workspace_id,event_id)VALUES($1,$2)",
      [f.workspace, event.id],
    );
    effects.push(Date.now() - restarted);
  });
  while (effects.length < 20 && Date.now() - restarted < 2800) await delay(20);
  expect(
    effects,
    `queue states/expiry after kill: ${JSON.stringify(queue)}`,
  ).toHaveLength(20);
  expect(Math.max(...effects)).toBeLessThan(3000);
  await stop(replacement);
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query("SELECT count(*)FROM test_crash_effects"),
        )
      ).rows[0].count,
    ),
  ).toBe(20);
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query(
            "SELECT count(*)FROM event_consumptions WHERE consumer='domain'",
          ),
        )
      ).rows[0].count,
    ),
  ).toBe(20);
});

async function completed(
  f: { eventIds: string[] },
  deadline = Date.now() + 4500,
) {
  while (Date.now() < deadline) {
    const rows = (
      await jobs.query(
        "SELECT state,retry_count FROM pgboss.job WHERE data->>'event_id'=ANY($1::text[])",
        [f.eventIds],
      )
    ).rows;
    if (
      rows.length === f.eventIds.length &&
      rows.every((x) => x.state === "completed")
    )
      return rows;
    await delay(20);
  }
  throw new Error("Queue did not complete measured fixture");
}

test("SIGKILL after a committed tenant effect rolls queue claim back and never repeats that effect", async () => {
  const f = await fixture(),
    dispatcher = await worker();
  await dispatcher.dispatchBatch(100);
  await stop(dispatcher);
  const child = await pausedChild("effect");
  await kill(child);
  expect(
    (
      await jobs.query(
        "SELECT state FROM pgboss.job WHERE data->>'event_id'=ANY($1::text[])",
        [f.eventIds],
      )
    ).rows.every((x) => x.state === "created"),
  ).toBe(true);
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query("SELECT count(*)FROM test_crash_effects"),
        )
      ).rows[0].count,
    ),
  ).toBe(1);
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query("SELECT count(*)FROM event_consumptions"),
        )
      ).rows[0].count,
    ),
  ).toBe(1);
  await delay(2000);
  const replacement = await worker();
  await replacement.consume(async (tx, event) => {
    await tx.query(
      "INSERT INTO test_crash_effects(workspace_id,event_id)VALUES($1,$2)",
      [event.workspace_id, event.id],
    );
  });
  const rows = await completed(f, Date.now() + 2800);
  await stop(replacement);
  expect(rows.every((x) => x.retry_count === 0)).toBe(true);
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query("SELECT count(*)FROM test_crash_effects"),
        )
      ).rows[0].count,
    ),
  ).toBe(20);
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query("SELECT count(*)FROM event_consumptions"),
        )
      ).rows[0].count,
    ),
  ).toBe(20);
});

test.each(["sql", "zero"])(
  "queue settlement %s failure rolls claim back, preserves one committed effect and never fails outside transaction",
  async (mode) => {
    const f = await fixture(1),
      dispatcher = await worker();
    await dispatcher.dispatchBatch(100);
    const boss = (dispatcher as unknown as { boss: PgBoss }).boss,
      original = boss.complete.bind(boss);
    let injected = false,
      effects = 0;
    const fail = vi.spyOn(boss, "fail");
    boss.complete = async (...args: Parameters<PgBoss["complete"]>) => {
      if (!injected) {
        injected = true;
        if (mode === "sql") {
          await args[3]?.db?.executeSql("SELECT missing_queue_failure");
        }
        const result = await original(...args);
        return { ...result, affected: 0 };
      }
      return original(...args);
    };
    await dispatcher.consume(async (tx, event) => {
      effects++;
      await tx.query(
        "INSERT INTO test_crash_effects(workspace_id,event_id)VALUES($1,$2)",
        [event.workspace_id, event.id],
      );
    });
    const rows = await completed(f);
    await stop(dispatcher);
    expect(injected).toBe(true);
    expect(effects).toBe(1);
    expect(fail).not.toHaveBeenCalled();
    expect(rows[0].retry_count).toBe(0);
    expect(
      Number(
        (
          await withTenant(tenant, f.workspace, (tx) =>
            tx.query("SELECT count(*)FROM test_crash_effects"),
          )
        ).rows[0].count,
      ),
    ).toBe(1);
  },
);

test("two manual consumers coexist and complete healthy jobs with no duplicate effects or retries", async () => {
  const f = await fixture(200),
    a = await worker(),
    b = await worker();
  await a.dispatchBatch(100);
  await b.dispatchBatch(100);
  const handler = async (tx: any, event: any) => {
    await tx.query(
      "INSERT INTO test_crash_effects(workspace_id,event_id)VALUES($1,$2)",
      [event.workspace_id, event.id],
    );
  };
  await Promise.all([a.consume(handler), b.consume(handler)]);
  const rows = await completed(f);
  await Promise.all([stop(a), stop(b)]);
  expect(rows.every((x) => x.retry_count === 0)).toBe(true);
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query("SELECT count(*)FROM test_crash_effects"),
        )
      ).rows[0].count,
    ),
  ).toBe(200);
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query("SELECT count(*)FROM event_consumptions"),
        )
      ).rows[0].count,
    ),
  ).toBe(200);
});

test("stop drains in-flight healthy tenant work and completes its queue job before closing boss", async () => {
  const f = await fixture(1),
    dispatcher = await worker();
  await dispatcher.dispatchBatch(100);
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>((resolve) => {
      release = resolve;
    }),
    ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
  await dispatcher.consume(async (tx, event) => {
    entered();
    await held;
    await tx.query(
      "INSERT INTO test_crash_effects(workspace_id,event_id)VALUES($1,$2)",
      [event.workspace_id, event.id],
    );
  });
  await ready;
  let stopped = false;
  const stopping = stop(dispatcher).then(() => {
    stopped = true;
  });
  await delay(50);
  expect(stopped).toBe(false);
  release();
  await stopping;
  expect(
    (
      await jobs.query(
        "SELECT state FROM pgboss.job WHERE data->>'event_id'=$1",
        [f.eventIds[0]],
      )
    ).rows[0].state,
  ).toBe("completed");
  const replacement = await worker();
  await replacement.consume(async (tx, event) => {
    await tx.query(
      "INSERT INTO test_crash_effects(workspace_id,event_id)VALUES($1,$2)",
      [event.workspace_id, event.id],
    );
  });
  await completed(f);
  await stop(replacement);
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query("SELECT count(*)FROM test_crash_effects"),
        )
      ).rows[0].count,
    ),
  ).toBe(1);
});

test("stop bounds a hanging handler and rejects its later query after the tenant client was released", async () => {
  const f = await fixture(1),
    dispatcher = await worker();
  await dispatcher.dispatchBatch(100);
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let lateQuery: Promise<unknown> | undefined;
  await dispatcher.consume(async (tx) => {
    entered();
    await held;
    lateQuery = Promise.resolve().then(() => tx.query("SELECT 1"));
    await lateQuery;
  });
  await ready;
  const started = Date.now();
  let stopped = false;
  const stopping = stop(dispatcher).then(() => {
    stopped = true;
  });
  await Promise.race([stopping, delay(6000)]);
  const stoppedWithinBound = stopped;
  release();
  await stopping;
  await delay(20);
  expect(stoppedWithinBound).toBe(true);
  expect(Date.now() - started).toBeLessThan(6200);
  await expect(lateQuery).rejects.toThrow(
    "Tenant handler transaction is closed",
  );
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query("SELECT count(*)FROM event_consumptions"),
        )
      ).rows[0].count,
    ),
  ).toBe(0);
});

test("a checked-out tenant backend disconnect does not crash the consumer and fences its abandoned callback", async () => {
  const f = await fixture(1),
    dispatcher = await worker();
  await dispatcher.dispatchBatch(100);
  let release!: () => void, entered!: (pid: number) => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<number>((resolve) => {
    entered = resolve;
  });
  let first = true,
    lateQuery: Promise<unknown> | undefined;
  await dispatcher.consume(async (tx, event) => {
    if (first) {
      first = false;
      entered((await tx.query("SELECT pg_backend_pid()AS pid")).rows[0].pid);
      await held;
      lateQuery = Promise.resolve().then(() => tx.query("SELECT 1"));
      await lateQuery;
      return;
    }
    await tx.query(
      "INSERT INTO test_crash_effects(workspace_id,event_id)VALUES($1,$2)",
      [event.workspace_id, event.id],
    );
  });
  const pid = await ready;
  await root.query(
    "SELECT pg_terminate_backend($1) WHERE EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND datname=current_database())",
    [pid],
  );
  const recovered = await completed(f);
  expect(recovered[0].retry_count).toBe(0);
  await stop(dispatcher);
  release();
  await delay(20);
  await expect(lateQuery).rejects.toThrow(
    "Tenant handler transaction is closed",
  );
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query("SELECT count(*)FROM test_crash_effects"),
        )
      ).rows[0].count,
    ),
  ).toBe(1);
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query("SELECT count(*)FROM event_consumptions"),
        )
      ).rows[0].count,
    ),
  ).toBe(1);
});

test("two hanging poisons persist retry progress while the healthy jobs behind them complete", async () => {
  const f = await fixture(22),
    dispatcher = await worker();
  await dispatcher.dispatchBatch(100);
  const poisons = f.eventIds.slice(0, 2),
    healthy = f.eventIds.slice(2);
  await jobs.query(
    "UPDATE pgboss.job SET priority=100 WHERE data->>'event_id'=ANY($1::text[])",
    [poisons],
  );
  await dispatcher.consume(async (tx, event) => {
    if (poisons.includes(event.id)) await new Promise(() => {});
    await tx.query(
      "INSERT INTO test_crash_effects(workspace_id,event_id)VALUES($1,$2)",
      [event.workspace_id, event.id],
    );
  });
  await delay(8500);
  const rows = (
    await jobs.query(
      "SELECT data->>'event_id'AS event_id,state,retry_count,retry_delay FROM pgboss.job WHERE data->>'event_id'=ANY($1::text[])",
      [f.eventIds],
    )
  ).rows;
  await stop(dispatcher);
  // Retire this fixture only after recording the real state, so its permanent
  // hanging jobs cannot interfere with subsequent independent fixtures.
  await jobs.query(
    "UPDATE pgboss.job SET state='completed' WHERE data->>'event_id'=ANY($1::text[])",
    [f.eventIds],
  );
  expect(
    rows.filter((r) => healthy.includes(r.event_id) && r.state === "completed"),
    JSON.stringify(rows),
  ).toHaveLength(20);
  expect(
    rows
      .filter((r) => healthy.includes(r.event_id))
      .every((r) => r.retry_count === 0),
  ).toBe(true);
  expect(
    rows.filter(
      (r) =>
        poisons.includes(r.event_id) &&
        (r.state === "retry" || r.state === "failed" || r.retry_count > 0),
    ),
    JSON.stringify(rows),
  ).toHaveLength(2);
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query("SELECT count(*)FROM event_consumptions"),
        )
      ).rows[0].count,
    ),
  ).toBe(20);
});

test("two transactional consumers sustain twenty offered jobs per second for ten seconds without accumulating a backlog", async () => {
  const f = await fixture(0),
    dispatcher = await worker();
  const offered = new Map<string, number>(),
    starts = new Map<string, number>(),
    samples: number[] = [];
  await dispatcher.consume(async (tx, event) => {
    if (event.workspace_id !== f.workspace) return;
    starts.set(event.id, Date.now());
    await tx.query(
      "INSERT INTO test_crash_effects(workspace_id,event_id)VALUES($1,$2)",
      [event.workspace_id, event.id],
    );
  });
  const started = Date.now();
  for (let i = 0; i < 200; i++) {
    const due = started + i * 50;
    if (Date.now() < due) await delay(due - Date.now());
    const id = randomUUID();
    offered.set(id, due);
    f.eventIds.push(id);
    await withTenant(tenant, f.workspace, (tx) =>
      enqueueEvent(tx, {
        id,
        type: "test.sustained",
        aggregate_id: randomUUID(),
      }),
    );
    await dispatcher.dispatchBatch(100);
    if (i % 20 === 19) samples.push(offered.size - starts.size);
  }
  const rows = await completed(f, Date.now() + 4500);
  await stop(dispatcher);
  expect(starts.size).toBe(200);
  expect(rows.every((row) => row.retry_count === 0)).toBe(true);
  expect(
    Math.max(...samples),
    `one-second offered backlog samples: ${samples}`,
  ).toBeLessThanOrEqual(20);
  expect(
    Math.max(...[...offered].map(([id, at]) => starts.get(id)! - at)),
  ).toBeLessThan(5000);
  expect(
    Number(
      (
        await withTenant(tenant, f.workspace, (tx) =>
          tx.query("SELECT count(*)FROM event_consumptions"),
        )
      ).rows[0].count,
    ),
  ).toBe(200);
});
