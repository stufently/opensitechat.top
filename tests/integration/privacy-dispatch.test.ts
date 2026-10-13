import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { afterAll, beforeAll, expect, test } from "vitest";
import { PgBoss } from "pg-boss";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";
import { OutboxDispatcher } from "../../packages/adapters/src/queue/outbox.js";
import { PrivacyQueueCleaner } from "../../packages/adapters/src/privacy/queue.js";
import {
  LocalTombstoneStore,
  enrollLocalTombstoneStore,
} from "../../packages/adapters/src/privacy/tombstones.js";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";

const db = attachmentDatabase();
let root: string;
let store: LocalTombstoneStore;
let storage: LocalStorage;

beforeAll(async () => {
  await db.start();
  root = await mkdtemp("/var/tmp/task14-helper-privacy-dispatch-");
  const directory = `${root}/journal`;
  const backupDirectory = `${root}/mirror`;
  const originId = randomUUID();
  await mkdir(directory, { mode: 0o700 });
  await mkdir(backupDirectory, { mode: 0o700 });
  await enrollLocalTombstoneStore({
    directory,
    backupDirectory,
    originId,
    retainedFrom: "2020-01-01T00:00:00.000Z",
  });
  store = new LocalTombstoneStore({ directory, backupDirectory, originId });
  storage = new LocalStorage(`${root}/files`);
}, 120_000);

afterAll(async () => {
  await db.stop();
  if (root) await rm(root, { recursive: true, force: true });
}, 120_000);

function sqlState(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return;
  return typeof error.code === "string" ? error.code : undefined;
}

function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  work.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} exceeded ${ms}ms`));
    }, ms);
  });
  timeout.catch(() => {});
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function delay(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function workspaceFixture() {
  const { actor } = await db.member();
  const site = (
    await db.root.query(
      "INSERT INTO sites(workspace_id,name) VALUES($1,'Dispatch') RETURNING id",
      [actor.workspaceId],
    )
  ).rows[0].id as string;
  const visitor = (
    await db.root.query(
      "INSERT INTO visitors(workspace_id,site_id) VALUES($1,$2) RETURNING id",
      [actor.workspaceId, site],
    )
  ).rows[0].id as string;
  const conversationId = randomUUID();
  const eventId = randomUUID();
  await withTenant(db.root, actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO conversations(id,workspace_id,site_id,visitor_id,next_seq,last_public_seq) VALUES($1,$2,$3,$4,2,1)",
      [conversationId, actor.workspaceId, site, visitor],
    );
    await tx.query(
      "INSERT INTO conversation_events(id,workspace_id,site_id,conversation_id,seq,public_seq,type,payload) VALUES($1,$2,$3,$4,1,1,'message.created','{}')",
      [eventId, actor.workspaceId, site, conversationId],
    );
    await tx.query(
      "INSERT INTO outbox_events(id,workspace_id,aggregate_id,event_type,dedupe_key,payload) VALUES($1::uuid,$2,$3,'message.created',$1::text,'{}')",
      [eventId, actor.workspaceId, conversationId],
    );
  });
  return { actor, site, visitor, conversationId, eventId };
}

async function backendBlockedBy(marker: string, blocker: number) {
  const result = await db.root.query(
    `SELECT pid::int AS pid, wait_event_type
     FROM pg_stat_activity
     WHERE datname = current_database()
       AND pid <> pg_backend_pid()
       AND state = 'active'
       AND wait_event_type = 'Lock'
       AND query LIKE $1`,
    [`%${marker}%`],
  );
  for (const row of result.rows as { pid: number }[]) {
    const blocked = await db.root.query(
      "SELECT pg_blocking_pids($1::int) AS pids",
      [row.pid],
    );
    const pids = blocked.rows[0]?.pids;
    if (Array.isArray(pids) && (pids as number[]).includes(blocker))
      return row.pid;
  }
  return 0;
}

test("visitor deletion waits on the dispatcher index lock, then both commit and the foreign workspace job stays", async () => {
  const subject = await workspaceFixture();
  const foreign = await workspaceFixture();
  const indexed = await db.root.query(
    `SELECT event_id::text AS event_id, state, available_at <= now() AS ready
     FROM outbox_index WHERE event_id = ANY($1::uuid[])`,
    [[subject.eventId, foreign.eventId]],
  );
  expect(indexed.rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        event_id: subject.eventId,
        state: "pending",
        ready: true,
      }),
      expect.objectContaining({
        event_id: foreign.eventId,
        state: "pending",
        ready: true,
      }),
    ]),
  );

  const dispatcher = new OutboxDispatcher(db.pool, db.jobs, db.config.jobUrl);
  const cleaner = new PrivacyQueueCleaner(db.config.jobUrl);
  const observer = new PgBoss({
    connectionString: db.config.jobUrl,
    schema: "pgboss",
    createSchema: false,
    migrate: true,
    schedule: false,
    supervise: false,
  });
  observer.on("error", () => {});
  const service = new PrivacyService(db.pool, storage, store, {
    hashingKey: db.config.hashingKey,
    queue: cleaner,
  });
  const control = await db.root.connect();
  control.on("error", () => {});
  let controlReleased = false;
  let dispatchPromise: Promise<number> | undefined;
  let deletionPromise: Promise<unknown> | undefined;
  let bodyFailed = false;
  const cleanupErrors: unknown[] = [];
  const releaseControl = async () => {
    if (controlReleased) return;
    controlReleased = true;
    await control.query("ROLLBACK").catch(() => {});
    control.release();
  };

  try {
    await dispatcher.start();
    await cleaner.start();
    await observer.start();
    await control.query("BEGIN");
    await control.query(
      "SELECT set_config('statement_timeout','5000',true), set_config('idle_in_transaction_session_timeout','10000',true)",
    );
    const held = await control.query(
      "SELECT id FROM outbox_events WHERE id = $1 FOR UPDATE",
      [subject.eventId],
    );
    expect(held.rowCount).toBe(1);
    const controlPid = (await control.query("SELECT pg_backend_pid() AS pid"))
      .rows[0].pid as number;

    let dispatchSettled = false;
    dispatchPromise = dispatcher.dispatchBatch(100).finally(() => {
      dispatchSettled = true;
    });
    dispatchPromise.catch(() => {});
    // acknowledge_outbox_job runs under the dispatcher's 5s statement_timeout.
    const ackBudget = Date.now() + 4_000;
    const withinAckBudget = (label: string) => {
      if (Date.now() > ackBudget)
        throw new Error(`${label} exceeded ack budget`);
    };

    let dispatcherPid = 0;
    while (!dispatcherPid) {
      withinAckBudget("dispatcher event wait");
      dispatcherPid = await backendBlockedBy(
        "acknowledge_outbox_job",
        controlPid,
      );
      if (!dispatcherPid) await delay(20);
    }
    expect(dispatchSettled).toBe(false);

    const probe = await db.root.connect();
    probe.on("error", () => {});
    let probeReleased = false;
    try {
      await probe.query("BEGIN");
      await probe.query(
        "SELECT set_config('statement_timeout','5000',true), set_config('idle_in_transaction_session_timeout','10000',true)",
      );
      let caught: unknown;
      try {
        await probe.query(
          "SELECT event_id FROM outbox_index WHERE event_id = $1 FOR UPDATE NOWAIT",
          [subject.eventId],
        );
      } catch (error) {
        caught = error;
      }
      expect(sqlState(caught)).toBe("55P03");
    } finally {
      if (!probeReleased) {
        probeReleased = true;
        await probe.query("ROLLBACK").catch(() => {});
        probe.release();
      }
    }

    dispatcherPid = await backendBlockedBy(
      "acknowledge_outbox_job",
      controlPid,
    );
    expect(dispatcherPid).toBeGreaterThan(0);
    expect(dispatchSettled).toBe(false);

    deletionPromise = service.requestDeletion(subject.actor, {
      kind: "visitor",
      id: subject.visitor,
    });
    deletionPromise.catch(() => {});

    let barrierPid = 0;
    while (!barrierPid) {
      withinAckBudget("deletion barrier wait");
      barrierPid = await backendBlockedBy("privacy_begin", dispatcherPid);
      if (!barrierPid) await delay(20);
    }
    expect(barrierPid).not.toBe(dispatcherPid);
    expect(dispatchSettled).toBe(false);

    const holdUntil = Date.now() + 1_100;
    withinAckBudget("deadlock window");
    while (Date.now() < holdUntil) {
      withinAckBudget("deadlock window");
      expect(dispatchSettled).toBe(false);
      expect(await backendBlockedBy("acknowledge_outbox_job", controlPid)).toBe(
        dispatcherPid,
      );
      expect(await backendBlockedBy("privacy_begin", dispatcherPid)).toBe(
        barrierPid,
      );
      await delay(100);
    }

    await control.query("COMMIT");
    control.release();
    controlReleased = true;

    const dispatched = await withDeadline(
      dispatchPromise,
      8_000,
      "dispatcher commit",
    );
    expect(dispatched).toBe(2);
    const job = (await withDeadline(
      deletionPromise,
      8_000,
      "deletion barrier commit",
    )) as { id: string; state: string };
    expect(job.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    const subjectBefore = await observer.findJobs("osc-events", {
      key: subject.eventId,
    });
    const foreignBefore = await observer.findJobs("osc-events", {
      key: foreign.eventId,
    });
    expect(subjectBefore.map((item) => item.data)).toEqual([
      { workspace_id: subject.actor.workspaceId, event_id: subject.eventId },
    ]);
    expect(foreignBefore.map((item) => item.data)).toEqual([
      { workspace_id: foreign.actor.workspaceId, event_id: foreign.eventId },
    ]);

    let completed = false;
    for (let attempt = 0; attempt < 20 && !completed; attempt += 1) {
      await service.tick(db.jobs);
      completed =
        (await service.jobForAccount({ userId: subject.actor.userId }, job.id))
          .state === "completed";
    }
    expect(completed).toBe(true);
    expect(
      await observer.findJobs("osc-events", { key: subject.eventId }),
    ).toEqual([]);
    const foreignAfter = await observer.findJobs("osc-events", {
      key: foreign.eventId,
    });
    expect(foreignAfter.map((item) => item.id)).toEqual(
      foreignBefore.map((item) => item.id),
    );
    expect(foreignAfter[0]?.data).toEqual({
      workspace_id: foreign.actor.workspaceId,
      event_id: foreign.eventId,
    });
  } catch (error) {
    bodyFailed = true;
    if (sqlState(error) === "40P01") {
      throw new Error("dispatcher and deletion barrier deadlocked", {
        cause: error,
      });
    }
    throw error;
  } finally {
    try {
      await withDeadline(releaseControl(), 5_000, "control release");
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (dispatchPromise) {
      try {
        await withDeadline(dispatchPromise, 15_000, "dispatcher drain");
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (deletionPromise) {
      try {
        await withDeadline(deletionPromise, 15_000, "deletion drain");
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    try {
      await withDeadline(dispatcher.stop(), 15_000, "dispatcher stop");
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      await withDeadline(cleaner.stop(), 15_000, "cleaner stop");
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      await withDeadline(observer.stop(), 15_000, "observer stop");
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      await withDeadline(service.stop(), 15_000, "privacy stop");
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  if (!bodyFailed && cleanupErrors.length) {
    throw new AggregateError(cleanupErrors, "privacy dispatch cleanup failed");
  }
}, 60_000);
