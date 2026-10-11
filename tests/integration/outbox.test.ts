import { beforeAll, afterAll, test, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import {
  enqueueEvent,
  OutboxDispatcher,
} from "../../packages/adapters/src/queue/outbox.js";
const db = attachmentDatabase(),
  c = db.config,
  tenant = db.pool,
  jobs = db.jobs;
beforeAll(() => db.start());
afterAll(() => db.stop());
test("rolled-back event has no global index; committed event dispatches and is acknowledged once", async () => {
  const f = await db.member(),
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
  try {
    await dispatcher.start();
    await dispatcher.dispatchBatch(100);
    await dispatcher.dispatchBatch(100);
    expect(
      (
        await jobs.query("SELECT state FROM outbox_index WHERE event_id=$1", [
          id,
        ])
      ).rows[0].state,
    ).toBe("done");
  } finally {
    await dispatcher.stop();
  }
});
