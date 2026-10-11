import { test, expect } from "vitest";
import { Pool, escapeIdentifier } from "pg";
import { randomUUID } from "node:crypto";
import { migrate } from "../../packages/db/src/migrate.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { createAuth } from "../../apps/api/src/plugins/auth.js";
import {
  OutboxDispatcher,
  enqueueEvent,
} from "../../packages/adapters/src/queue/outbox.js";
test.each([false, true])(
  "workers process a twenty-event burst within five seconds, including when a poison event exists: %s",
  async (poison) => {
    const base = testConfig(),
      database = `osc_queue_${randomUUID().replaceAll("-", "")}`,
      admin = new Pool({ connectionString: base.migrationUrl });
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
    let tenant: Pool | undefined,
      jobs: Pool | undefined,
      auth: Pool | undefined,
      dispatcher: OutboxDispatcher | undefined;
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
          email: "burst@example.test",
          password: "Strong-burst-password!42",
          name: "Burst",
        },
      });
      const workspace = (
        await auth.query("SELECT create_workspace($1,$2,$3)AS id", [
          user.user.id,
          "Burst",
          "selfhosted",
        ])
      ).rows[0].id;
      dispatcher = new OutboxDispatcher(tenant, jobs, c.jobUrl);
      await dispatcher.start();
      if (poison) {
        const poisonId = await withTenant(tenant, workspace, (tx) =>
          enqueueEvent(tx, {
            type: "test.poison",
            aggregate_id: randomUUID(),
          }),
        );
        await dispatcher.dispatchBatch(1);
        await jobs.query(
          "UPDATE pgboss.job SET priority=100 WHERE data->>'event_id'=$1",
          [poisonId],
        );
      }
      await withTenant(tenant, workspace, async (tx) => {
        for (let i = 0; i < 20; i++)
          await enqueueEvent(tx, {
            type: "test.burst",
            aggregate_id: randomUUID(),
          });
      });
      await dispatcher.dispatchBatch(100);
      const started = Date.now(),
        times: number[] = [];
      await dispatcher.consume(async (_tx, event) => {
        if (event.event_type === "test.poison")
          throw new Error("Poison fixture");
        times.push(Date.now() - started);
      });
      while (times.length < 20 && Date.now() - started < 4500)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(times).toHaveLength(20);
      expect(Math.max(...times)).toBeLessThan(5000);
      await dispatcher.stop();
      dispatcher = undefined;
      const count = await withTenant(tenant, workspace, (tx) =>
        tx.query("SELECT count(*)FROM event_consumptions"),
      );
      expect(Number(count.rows[0].count)).toBe(20);
      const healthyJobs = await jobs.query(
        "SELECT state,retry_count FROM pgboss.job WHERE name='osc-events' AND data->>'event_id' IN (SELECT event_id::text FROM outbox_index WHERE workspace_id=$1)",
        [workspace],
      );
      expect(
        healthyJobs.rows.filter(
          (job) => job.state === "completed" && Number(job.retry_count) === 0,
        ),
      ).toHaveLength(20);
    } finally {
      await dispatcher?.stop();
      await Promise.all([tenant?.end(), jobs?.end(), auth?.end()]);
      await admin.query(`DROP DATABASE ${escapeIdentifier(database)}`);
      await admin.end();
    }
  },
);
