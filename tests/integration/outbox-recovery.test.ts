import { test, expect } from "vitest";
import { Pool, escapeIdentifier } from "pg";
import { PgBoss } from "pg-boss";
import { randomUUID } from "node:crypto";
import { migrate } from "../../packages/db/src/migrate.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { createAuth } from "../../apps/api/src/plugins/auth.js";
import {
  OutboxDispatcher,
  enqueueEvent,
} from "../../packages/adapters/src/queue/outbox.js";

test("expired dispatcher leases recover queue-before-ACK crashes without repeating domain effects; stale fences cannot acknowledge", async () => {
  const base = testConfig(),
    database = `osc_recovery_${randomUUID().replaceAll("-", "")}`;
  const change = (dsn: string) => {
    const url = new URL(dsn);
    url.pathname = `/${database}`;
    return url.href;
  };
  const c = {
    ...base,
    migrationUrl: change(base.migrationUrl),
    tenantUrl: change(base.tenantUrl),
    authUrl: change(base.authUrl),
    jobUrl: change(base.jobUrl),
    realtimeUrl: change(base.realtimeUrl),
  };
  const admin = new Pool({ connectionString: base.migrationUrl });
  let tenant: Pool | undefined,
    jobs: Pool | undefined,
    auth: Pool | undefined,
    dispatcher: OutboxDispatcher | undefined,
    producer: PgBoss | undefined;
  await admin.query(`CREATE DATABASE ${escapeIdentifier(database)}`);
  try {
    await migrate(c.migrationUrl, [
      c.tenantUrl,
      c.authUrl,
      c.jobUrl,
      c.realtimeUrl,
    ]);
    tenant = new Pool({ connectionString: c.tenantUrl });
    jobs = new Pool({ connectionString: c.jobUrl });
    auth = new Pool({ connectionString: c.authUrl });
    const user = await createAuth(auth, c).api.signUpEmail({
      body: {
        email: "recovery@example.test",
        password: "Strong-recovery-password!42",
        name: "Recovery",
      },
    });
    const workspace = (
      await auth.query("SELECT create_workspace($1,$2,$3)AS id", [
        user.user.id,
        "Recovery",
        "selfhosted",
      ])
    ).rows[0].id;
    const staleId = await withTenant(tenant, workspace, (tx) =>
      enqueueEvent(tx, { type: "test.stale", aggregate_id: randomUUID() }),
    );
    await jobs.query(
      "UPDATE outbox_index SET state='leased',fence=2,lease_until=now()+interval'30 seconds' WHERE event_id=$1",
      [staleId],
    );
    const stale = await withTenant(tenant, workspace, (tx) =>
      tx.query("SELECT acknowledge_outbox($1,1) AS acknowledged", [staleId]),
    );
    expect(stale.rows[0].acknowledged).toBe(false);
    expect(
      (
        await withTenant(tenant, workspace, (tx) =>
          tx.query("SELECT state FROM outbox_events WHERE id=$1", [staleId]),
        )
      ).rows[0].state,
    ).toBe("pending");
    expect(
      (
        await withTenant(tenant, workspace, (tx) =>
          tx.query("SELECT acknowledge_outbox($1,2) AS acknowledged", [
            staleId,
          ]),
        )
      ).rows[0].acknowledged,
    ).toBe(true);

    const eventId = await withTenant(tenant, workspace, (tx) =>
      enqueueEvent(tx, { type: "test.replay", aggregate_id: randomUUID() }),
    );
    dispatcher = new OutboxDispatcher(tenant, jobs, c.jobUrl);
    await dispatcher.start();
    // Persist the queue enqueue and lease, but leave the canonical outbox ACK uncommitted.
    // These are the durable states left by a dispatcher that dies between the two writes.
    await jobs.query(
      "UPDATE outbox_index SET state='leased',fence=1,lease_until=now()+interval'30 seconds' WHERE event_id=$1",
      [eventId],
    );
    producer = new PgBoss({
      connectionString: c.jobUrl,
      schema: "pgboss",
      createSchema: false,
    });
    await producer.start();
    await producer.send(
      "osc-events",
      { workspace_id: workspace, event_id: eventId },
      { singletonKey: eventId, expireInSeconds: 30, retryLimit: 5 },
    );
    expect(await dispatcher.dispatchBatch()).toBe(0);
    await dispatcher.consume(async (tx) => {
      await tx.query("UPDATE workspaces SET name=name||' effect' WHERE id=$1", [
        workspace,
      ]);
    });
    async function waitForCompleted(expected: number) {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const result = await jobs!.query(
          "SELECT count(*) AS count FROM pgboss.job WHERE name='osc-events' AND data->>'event_id'=$1 AND state='completed'",
          [eventId],
        );
        if (Number(result.rows[0].count) === expected) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error("Replay queue completion deadline exceeded");
    }
    await waitForCompleted(1);
    await jobs.query(
      "UPDATE outbox_index SET lease_until=now()-interval'1 second' WHERE event_id=$1",
      [eventId],
    );
    expect(await dispatcher.dispatchBatch()).toBe(1);
    await waitForCompleted(2);
    const result = await withTenant(tenant, workspace, async (tx) => ({
      name: (
        await tx.query("SELECT name FROM workspaces WHERE id=$1", [workspace])
      ).rows[0].name,
      receipts: Number(
        (
          await tx.query(
            "SELECT count(*)AS count FROM event_consumptions WHERE event_id=$1",
            [eventId],
          )
        ).rows[0].count,
      ),
      state: (
        await tx.query("SELECT state FROM outbox_events WHERE id=$1", [eventId])
      ).rows[0].state,
    }));
    expect(result).toEqual({
      name: "Recovery effect",
      receipts: 1,
      state: "done",
    });
    expect(
      (
        await jobs.query("SELECT fence FROM outbox_index WHERE event_id=$1", [
          eventId,
        ])
      ).rows[0].fence,
    ).toBe(2);
  } finally {
    await producer?.stop();
    await dispatcher?.stop();
    await Promise.all([tenant?.end(), jobs?.end(), auth?.end()]);
    await admin.query(`DROP DATABASE ${escapeIdentifier(database)}`);
    await admin.end();
  }
});
