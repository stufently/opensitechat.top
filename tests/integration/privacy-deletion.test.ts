import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { beforeAll, afterAll, test, expect } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";
import {
  LocalTombstoneStore,
  enrollLocalTombstoneStore,
} from "../../packages/adapters/src/privacy/tombstones.js";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
const db = attachmentDatabase();
let root: string, store: LocalTombstoneStore, storage: LocalStorage;
beforeAll(async () => {
  await db.start();
  root = await mkdtemp("/var/tmp/task14-helper-privacy-");
  const directory = `${root}/journal`,
    backupDirectory = `${root}/mirror`,
    originId = randomUUID();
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
});
afterAll(async () => {
  await db.stop();
  await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const { actor } = await db.member();
  const site = (
    await db.root.query(
      "INSERT INTO sites(workspace_id,name)VALUES($1,'Privacy') RETURNING id",
      [actor.workspaceId],
    )
  ).rows[0].id;
  const visitor = (
    await db.root.query(
      "INSERT INTO visitors(workspace_id,site_id)VALUES($1,$2) RETURNING id",
      [actor.workspaceId, site],
    )
  ).rows[0].id;
  return { actor, site, visitor };
}
test("deletion: durable intent before ACK and safe authenticated account polling", async () => {
  const f = await fixture();
  const service = new PrivacyService(db.pool, storage, store, {
    queue: { async deleteEvent() {} },
    hashingKey: db.config.hashingKey,
  });
  try {
    const job = await service.requestDeletion(f.actor, {
      kind: "visitor",
      id: f.visitor,
    });
    expect(job.state).toBe("queued");
    expect(await service.job(f.actor, job.id)).toEqual(job);
    expect(
      await service.jobForAccount({ userId: f.actor.userId }, job.id),
    ).toEqual(job);
    await expect(
      service.jobForAccount({ userId: "another-account" }, job.id),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(JSON.stringify(job)).not.toMatch(
      /visitor_id|requester_hash|digest|intent/,
    );
    expect(
      (
        await db.root.query(
          "SELECT receipt,state FROM privacy_jobs WHERE id=$1",
          [job.id],
        )
      ).rows[0].receipt,
    ).not.toBeNull();
  } finally {
    await service.stop();
  }
});
test("deletion: journal failure keeps PREPARING barrier and stable retry", async () => {
  const f = await fixture();
  let failing = true;
  const port = {
    coverage: store.coverage.bind(store),
    records: store.records.bind(store),
    appendAndSync: async (
      ...args: Parameters<LocalTombstoneStore["appendAndSync"]>
    ) => {
      if (failing) throw new Error("private path not public");
      return store.appendAndSync(...args);
    },
  };
  const service = new PrivacyService(db.pool, storage, port, {
    queue: { async deleteEvent() {} },
    hashingKey: db.config.hashingKey,
  });
  try {
    await expect(
      service.requestDeletion(f.actor, { kind: "visitor", id: f.visitor }),
    ).rejects.toMatchObject({ code: "PRIVACY_JOURNAL_UNAVAILABLE" });
    const pending = (
      await db.root.query(
        "SELECT id,state,receipt FROM privacy_jobs WHERE workspace_id=$1",
        [f.actor.workspaceId],
      )
    ).rows[0];
    expect(pending.state).toBe("preparing");
    expect(pending.receipt).toBeNull();
    expect(
      (
        await db.root.query("SELECT deleted_at FROM visitors WHERE id=$1", [
          f.visitor,
        ])
      ).rows[0].deleted_at,
    ).not.toBeNull();
    failing = false;
    expect(
      (
        await service.requestDeletion(f.actor, {
          kind: "visitor",
          id: f.visitor,
        })
      ).id,
    ).toBe(pending.id);
  } finally {
    await service.stop();
  }
});

test("deletion: fenced visitor purge removes conversation payload while another visitor survives", async () => {
  const f = await fixture(),
    other = await fixture();
  const cid = randomUUID(),
    mid = randomUUID();
  await withTenant(db.root, f.actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO conversations(id,workspace_id,site_id,visitor_id)VALUES($1,$2,$3,$4)",
      [cid, f.actor.workspaceId, f.site, f.visitor],
    );
    await tx.query(
      "INSERT INTO messages(id,workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id)VALUES($1,$2,$3,$4,1,1,'visitor','erase me',$5)",
      [mid, f.actor.workspaceId, f.site, cid, randomUUID()],
    );
  });
  const service = new PrivacyService(db.pool, storage, store, {
    queue: { async deleteEvent() {} },
    hashingKey: db.config.hashingKey,
  });
  try {
    const job = await service.requestDeletion(f.actor, {
      kind: "visitor",
      id: f.visitor,
    });
    for (let step = 0; step < 100; step++) {
      const claim = (await db.jobs.query("SELECT * FROM claim_privacy_job()"))
        .rows[0];
      if (!claim) break;
      for (let n = 0; n < 100; n++) {
        const result = await withTenant(db.pool, claim.workspace_id, (tx) =>
          tx.query("SELECT privacy_purge_step($1,$2) AS result", [
            claim.id,
            claim.fence,
          ]),
        );
        if (result.rows[0].result.completed) break;
      }
    }
    expect(
      (await service.jobForAccount({ userId: f.actor.userId }, job.id)).state,
    ).toBe("completed");
    expect(
      (
        await db.root.query(
          "SELECT id FROM messages WHERE conversation_id=$1",
          [cid],
        )
      ).rowCount,
    ).toBe(0);
    expect(
      (await db.root.query("SELECT id FROM conversations WHERE id=$1", [cid]))
        .rowCount,
    ).toBe(0);
    expect(
      (
        await db.root.query("SELECT id FROM visitors WHERE id=$1", [
          other.visitor,
        ])
      ).rowCount,
    ).toBe(1);
  } finally {
    await service.stop();
  }
});

test("deletion: worker repairs a workspace PREPARING intent after journal recovery", async () => {
  const f = await fixture();
  let failing = true;
  const port = {
    coverage: store.coverage.bind(store),
    records: store.records.bind(store),
    appendAndSync: async (
      ...args: Parameters<LocalTombstoneStore["appendAndSync"]>
    ) => {
      if (failing) throw new Error("journal offline");
      return store.appendAndSync(...args);
    },
  };
  const service = new PrivacyService(db.pool, storage, port, {
    queue: { async deleteEvent() {} },
    hashingKey: db.config.hashingKey,
  });
  try {
    await expect(
      service.requestDeletion(f.actor, { kind: "workspace" }),
    ).rejects.toMatchObject({ code: "PRIVACY_JOURNAL_UNAVAILABLE" });
    const saved = (
      await db.root.query("SELECT id FROM privacy_jobs WHERE workspace_id=$1", [
        f.actor.workspaceId,
      ])
    ).rows[0];
    failing = false;
    await service.tick(db.jobs);
    expect(
      (await service.jobForAccount({ userId: f.actor.userId }, saved.id)).state,
    ).toBe("completed");
  } finally {
    await service.stop();
  }
});
