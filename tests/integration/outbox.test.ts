import { beforeAll, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { migrate } from "../../packages/db/src/migrate.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
import {
  enqueueEvent,
  OutboxDispatcher,
} from "../../packages/adapters/src/queue/outbox.js";
const c = testConfig(),
  tenant = new Pool({ connectionString: c.tenantUrl }),
  jobs = new Pool({ connectionString: c.jobUrl });
beforeAll(() =>
  migrate(c.migrationUrl, [c.tenantUrl, c.authUrl, c.jobUrl, c.realtimeUrl]),
);
afterAll(async () => {
  await tenant.end();
  await jobs.end();
});
test("rolled-back event has no global index; committed event dispatches and is acknowledged once", async () => {
  const f = await memberFixture(),
    id = randomUUID();
  await expect(
    withTenant(tenant, f.actor.workspaceId, async (tx) => {
      await enqueueEvent(tx, { id, type: "test", aggregate_id: randomUUID() });
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect(
    (await jobs.query("SELECT * FROM outbox_index WHERE event_id=$1", [id]))
      .rows,
  ).toHaveLength(0);
  await withTenant(tenant, f.actor.workspaceId, (tx) =>
    enqueueEvent(tx, { id, type: "test", aggregate_id: randomUUID() }),
  );
  const dispatcher = new OutboxDispatcher(tenant, jobs, c.jobUrl);
  await dispatcher.start();
  await dispatcher.dispatchBatch(100);
  await dispatcher.dispatchBatch(100);
  expect(
    (await jobs.query("SELECT state FROM outbox_index WHERE event_id=$1", [id]))
      .rows[0].state,
  ).toBe("done");
  await dispatcher.stop();
});
