import { afterAll, beforeAll, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { PgBoss } from "pg-boss";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { PrivacyQueueCleaner } from "../../packages/adapters/src/privacy/queue.js";

const db = attachmentDatabase();

beforeAll(() => db.start());
afterAll(() => db.stop());

async function openQueue() {
  const boss = new PgBoss({
    connectionString: db.config.jobUrl,
    schema: "pgboss",
    createSchema: false,
    migrate: true,
    schedule: false,
    supervise: false,
  });
  boss.on("error", () => {});
  try {
    await boss.start();
    await boss.createQueue("osc-events");
    return boss;
  } catch (error) {
    await boss.stop().catch(() => undefined);
    throw error;
  }
}

async function sendEvent(
  boss: PgBoss,
  workspaceId: string,
  eventId: string,
  payload: Record<string, unknown> = {
    workspace_id: workspaceId,
    event_id: eventId,
  },
) {
  const id = await boss.send("osc-events", payload, { singletonKey: eventId });
  if (!id) throw new Error("queue send failed");
  return id;
}

test("deletes the selected event, leaves a foreign event, and repeats cleanly", async () => {
  const boss = await openQueue();
  const cleaner = new PrivacyQueueCleaner(db.config.jobUrl);
  const workspaceId = randomUUID();
  const eventId = randomUUID();
  const foreignWorkspace = randomUUID();
  const foreignEvent = randomUUID();
  try {
    await cleaner.start();
    await sendEvent(boss, workspaceId, eventId);
    const foreignId = await sendEvent(boss, foreignWorkspace, foreignEvent);
    await cleaner.deleteEvent({ workspaceId, eventId });
    expect(await boss.findJobs("osc-events", { key: eventId })).toEqual([]);
    await cleaner.deleteEvent({ workspaceId, eventId });
    await cleaner.deleteEvent({
      workspaceId: randomUUID(),
      eventId: randomUUID(),
    });
    const left = await boss.findJobs("osc-events", { key: foreignEvent });
    expect(left.map((job) => job.id)).toEqual([foreignId]);
    expect(left[0]?.data).toEqual({
      workspace_id: foreignWorkspace,
      event_id: foreignEvent,
    });
  } finally {
    await cleaner.stop();
    await boss.stop();
  }
});

test("rejects a foreign payload and leaves that job in place", async () => {
  const boss = await openQueue();
  const cleaner = new PrivacyQueueCleaner(db.config.jobUrl);
  const workspaceId = randomUUID();
  const eventId = randomUUID();
  const foreignWorkspace = randomUUID();
  try {
    await cleaner.start();
    const id = await sendEvent(boss, foreignWorkspace, eventId, {
      workspace_id: foreignWorkspace,
      event_id: eventId,
    });
    await expect(cleaner.deleteEvent({ workspaceId, eventId })).rejects.toThrow(
      /rejected/,
    );
    const left = await boss.findJobs("osc-events", { key: eventId });
    expect(left.map((job) => job.id)).toEqual([id]);
    expect(left[0]?.data).toEqual({
      workspace_id: foreignWorkspace,
      event_id: eventId,
    });
  } finally {
    await cleaner.stop();
    await boss.stop();
  }
});

test("rejects a malformed payload and leaves that job in place", async () => {
  const boss = await openQueue();
  const cleaner = new PrivacyQueueCleaner(db.config.jobUrl);
  const workspaceId = randomUUID();
  const eventId = randomUUID();
  try {
    await cleaner.start();
    const id = await sendEvent(boss, workspaceId, eventId, {
      workspace_id: workspaceId,
      event_id: eventId,
      extra: true,
    });
    await expect(cleaner.deleteEvent({ workspaceId, eventId })).rejects.toThrow(
      /rejected/,
    );
    const left = await boss.findJobs("osc-events", { key: eventId });
    expect(left.map((job) => job.id)).toEqual([id]);
    expect(left[0]?.data).toEqual({
      workspace_id: workspaceId,
      event_id: eventId,
      extra: true,
    });
  } finally {
    await cleaner.stop();
    await boss.stop();
  }
});

test("an abort before the call does not remove or complete the job", async () => {
  const boss = await openQueue();
  const cleaner = new PrivacyQueueCleaner(db.config.jobUrl);
  const workspaceId = randomUUID();
  const eventId = randomUUID();
  try {
    await cleaner.start();
    const id = await sendEvent(boss, workspaceId, eventId);
    await expect(
      cleaner.deleteEvent({
        workspaceId,
        eventId,
        signal: AbortSignal.abort(new Error("purge aborted")),
      }),
    ).rejects.toThrow("purge aborted");
    const left = await boss.findJobs("osc-events", { key: eventId });
    expect(left.map((job) => job.id)).toEqual([id]);
    expect(left[0]?.state).not.toBe("completed");
    expect(left[0]?.data).toEqual({
      workspace_id: workspaceId,
      event_id: eventId,
    });
  } finally {
    await cleaner.stop();
    await boss.stop();
  }
});

test("rejects a non-uuid selector before touching a queued job", async () => {
  const boss = await openQueue();
  const cleaner = new PrivacyQueueCleaner(db.config.jobUrl);
  const eventId = randomUUID();
  const workspaceId = randomUUID();
  try {
    await cleaner.start();
    const id = await sendEvent(boss, workspaceId, eventId);
    await expect(
      cleaner.deleteEvent({ workspaceId: "not-a-uuid", eventId }),
    ).rejects.toThrow(/rejected/);
    const left = await boss.findJobs("osc-events", { key: eventId });
    expect(left.map((job) => job.id)).toEqual([id]);
  } finally {
    await cleaner.stop();
    await boss.stop();
  }
});
