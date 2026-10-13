import { afterAll, beforeAll, expect, test } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Pool, type PoolClient } from "pg";
import sharp from "sharp";

import { testConfig } from "../../packages/test-support/src/config.js";
import { migrate } from "../../packages/db/src/migrate.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import {
  PostgresOperations,
  runPrivateCommand,
} from "../../scripts/operations/postgres.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";
import { RetentionService } from "../../packages/domain/src/privacy/retention.js";
import { deletedCommandHash } from "../../packages/domain/src/privacy/tombstones.js";
import {
  enrollLocalTombstoneStore,
  LocalTombstoneStore,
} from "../../packages/adapters/src/privacy/tombstones.js";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";

const config = testConfig();
const exec = promisify(execFile);
const name = `osc-restore-${randomUUID()}`;
const password = randomUUID().replaceAll("-", "");
const roles = ["osc_tenant", "osc_auth", "osc_job", "osc_realtime"];
const kept = "2020-01-01T00:00:00.000Z";
let root: string,
  admin: Pool,
  port: string,
  image: Buffer,
  started = false;
const url = (db: string, role = "postgres") =>
  `postgresql://${role}:${password}@127.0.0.1:${port}/${db}`;
const openClients = new WeakMap<Pool, Set<PoolClient>>();
const endedClients = new WeakMap<Pool, WeakSet<PoolClient>>();
const removeWaiters = new WeakMap<Pool, Set<() => void>>();

function openPool(options: ConstructorParameters<typeof Pool>[0]): Pool {
  const pool = new Pool(options);
  const clients = new Set<PoolClient>();
  const ended = new WeakSet<PoolClient>();
  openClients.set(pool, clients);
  endedClients.set(pool, ended);
  removeWaiters.set(pool, new Set());
  pool.on("connect", (client) => {
    clients.add(client);
    client.on("end", () => {
      ended.add(client);
    });
  });
  pool.on("remove", (client) => {
    clients.delete(client);
    if (clients.size === 0) {
      for (const wake of removeWaiters.get(pool) ?? []) wake();
    }
  });
  return pool;
}

function waitUntilRemoved(pool: Pool): Promise<void> {
  const clients = openClients.get(pool);
  const ended = endedClients.get(pool);
  if (!clients || clients.size === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const waiters = removeWaiters.get(pool)!;
    const timer = setTimeout(() => {
      waiters.delete(wake);
      let endedCount = 0;
      for (const client of clients) if (ended?.has(client)) endedCount += 1;
      reject(
        new Error(
          `pool remove did not finish for ${clients.size} owned client(s); ${endedCount} already emitted end`,
        ),
      );
    }, 5_000);
    const wake = () => {
      if (clients.size !== 0) return;
      clearTimeout(timer);
      waiters.delete(wake);
      resolve();
    };
    waiters.add(wake);
  });
}

async function closePool(pool: Pool): Promise<void> {
  const removed = waitUntilRemoved(pool);
  const outcomes = await Promise.allSettled([pool.end(), removed]);
  const errors = outcomes.flatMap((outcome) =>
    outcome.status === "rejected" ? [outcome.reason] : [],
  );
  if (errors.length > 0) throw new AggregateError(errors, "pool close failed");
}

function throwAggregate(errors: unknown[], message: string): void {
  if (errors.length > 0) throw new AggregateError(errors, message);
}

async function finishOwned(
  stops: Array<() => Promise<unknown>>,
  drop: () => Promise<void>,
): Promise<void> {
  const errors: unknown[] = [];
  for (const stop of stops) {
    try {
      await stop();
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    await drop();
  } catch (error) {
    errors.push(error);
  }
  throwAggregate(errors, "owned cleanup failed");
}

function makeOperations(db: string) {
  return new PostgresOperations(url(db), (tool, args, options) =>
    runPrivateCommand(
      "docker",
      [
        "exec",
        "-i",
        name,
        tool,
        "-U",
        "postgres",
        ...args.map((x) => (x === "service=osc_operations" ? db : x)),
      ],
      options,
    ),
  );
}

async function waitForNoOwnedBackends(databases: string[]): Promise<void> {
  const deadline = Date.now() + 5_000;
  let remaining = -1;
  for (;;) {
    const found = await admin.query<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM pg_stat_activity
        WHERE datname = ANY($1::name[])
          AND pid <> pg_backend_pid()`,
      [databases],
    );
    remaining = found.rows[0]!.n;
    if (remaining === 0) return;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(
    remaining,
    `timeout waiting for zero clients on ${databases.join(", ")}`,
  ).toBe(0);
}

beforeAll(async () => {
  image = await sharp({
    create: { width: 2, height: 3, channels: 3, background: "#123456" },
  })
    .png()
    .toBuffer();
  root = await mkdtemp("/var/tmp/osc-restore-pg-");
  await writeFile(
    join(root, "postgres.env"),
    `POSTGRES_PASSWORD=${password}\n`,
    { mode: 0o600 },
  );
  await exec("docker", [
    "run",
    "--detach",
    "--name",
    name,
    "--label",
    `io.opensitechat.test=${name}`,
    "--network",
    "bridge",
    "--publish",
    "127.0.0.1::5432",
    "--env-file",
    join(root, "postgres.env"),
    "pgvector/pgvector:pg17@sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d",
  ]);
  started = true;
  port = (await exec("docker", ["port", name, "5432/tcp"])).stdout
    .trim()
    .split(":")
    .at(-1)!;
  admin = openPool({ connectionString: url("postgres"), max: 2 });
  for (let i = 0; ; i++) {
    try {
      await admin.query("SELECT 1");
      break;
    } catch (e) {
      if (i > 100) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}, 60_000);

afterAll(async () => {
  const errors: unknown[] = [];
  let drained = !admin;
  if (admin) {
    try {
      await closePool(admin);
      drained = true;
    } catch (error) {
      errors.push(error);
    }
  }
  if (drained && started) {
    try {
      await exec("docker", ["rm", "--force", name]);
    } catch (error) {
      errors.push(error);
    }
  }
  if (root) {
    try {
      await rm(root, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
  }
  throwAggregate(errors, "shared fixture cleanup failed");
});

function id(prefix: string) {
  return `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
}
async function pair(label: string) {
  const sourceDb = id(label),
    targetDb = id(`${label}t`);
  await admin.query(`CREATE DATABASE ${sourceDb}`);
  await admin.query(`CREATE DATABASE ${targetDb}`);
  await migrate(
    url(sourceDb),
    roles.map((role) => url(sourceDb, role)),
  );
  const pools = [
    url(sourceDb),
    url(sourceDb, "osc_tenant"),
    url(sourceDb, "osc_job"),
    url(targetDb),
    url(targetDb, "osc_tenant"),
    url(targetDb, "osc_job"),
  ].map((connectionString) => openPool({ connectionString, max: 2 }));
  const sourceRoot = pools[0]!,
    sourceTenant = pools[1]!,
    sourceJobs = pools[2]!,
    targetRoot = pools[3]!,
    targetTenant = pools[4]!,
    targetJobs = pools[5]!;
  const sourceAuth = openPool({ connectionString: url(sourceDb, "osc_auth") }),
    targetAuth = openPool({ connectionString: url(targetDb, "osc_auth") });
  pools.push(sourceAuth, targetAuth);
  const operations = new Map<string, PostgresOperations>();
  const operationsFor = (db: string) => {
    if (db !== sourceDb && db !== targetDb) {
      throw new Error(`refusing unmanaged operations pool for ${db}`);
    }
    let existing = operations.get(db);
    if (!existing) {
      existing = makeOperations(db);
      operations.set(db, existing);
    }
    return existing;
  };
  return {
    sourceAuth,
    targetAuth,
    sourceDb,
    targetDb,
    sourceRoot,
    sourceTenant,
    sourceJobs,
    targetRoot,
    targetTenant,
    targetJobs,
    operations: operationsFor,
    async drop() {
      const errors: unknown[] = [];
      for (const operation of operations.values()) {
        try {
          await operation.close();
        } catch (error) {
          errors.push(error);
        }
      }
      for (const pool of pools) {
        try {
          await closePool(pool);
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        await waitForNoOwnedBackends([sourceDb, targetDb]);
        await admin.query(`DROP DATABASE ${sourceDb}`);
        await admin.query(`DROP DATABASE ${targetDb}`);
      } catch (error) {
        errors.push(error);
      }
      throwAggregate(errors, "pair cleanup failed");
    },
  };
}
async function ledger() {
  const originId = randomUUID();
  const directory = join(root, originId, "journal"),
    backupDirectory = join(root, originId, "mirror"),
    files = join(root, originId, "files");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(backupDirectory, { recursive: true, mode: 0o700 });
  await mkdir(files, { recursive: true, mode: 0o700 });
  await enrollLocalTombstoneStore({
    directory,
    backupDirectory,
    originId,
    retainedFrom: kept,
  });
  return {
    originId,
    store: new LocalTombstoneStore({ directory, backupDirectory, originId }),
    storage: new LocalStorage(files),
  };
}
async function owner(pool: Pool) {
  const userId = randomUUID(),
    workspaceId = randomUUID(),
    membershipId = randomUUID();
  await pool.query(
    `INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,'Owner',$1||'@test.invalid',true,now(),now())`,
    [userId],
  );
  await pool.query(
    "INSERT INTO workspaces(id,name,mode) VALUES ($1,'Desk','selfhosted')",
    [workspaceId],
  );
  await pool.query(
    "INSERT INTO memberships(id,workspace_id,user_id,role) VALUES ($1,$2,$3,'owner')",
    [membershipId, workspaceId, userId],
  );
  await pool.query(
    'INSERT INTO account (id,"userId","accountId","providerId") VALUES ($1,$2,$2,\'credential\')',
    [randomUUID(), userId],
  );
  return {
    kind: "member" as const,
    userId,
    workspaceId,
    membershipId,
    role: "owner" as const,
  };
}
const n = (pool: Pool, sql: string, args: unknown[]) =>
  pool.query(sql, args).then((r) => r.rows[0].n as number);
const pinOf = async (store: LocalTombstoneStore, requiredFrom: string) => {
  const coverage = await store.coverage();
  expect(requiredFrom >= coverage.retained_from).toBe(true);
  expect(requiredFrom >= kept).toBe(true);
  return {
    expectedLedgerId: coverage.ledger_id,
    expectedOriginId: coverage.origin_id,
    requiredFrom,
    through: coverage.head,
  };
};

test("replay drops a restored visitor that was only preparing in the snapshot", async () => {
  const box = await pair("vis"),
    book = await ledger();
  const actor = await owner(box.sourceRoot);
  const site = (
    await box.sourceRoot.query(
      "INSERT INTO sites(workspace_id,name) VALUES ($1,'Privacy') RETURNING id",
      [actor.workspaceId],
    )
  ).rows[0].id as string;
  const visitor = (
    await box.sourceRoot.query(
      "INSERT INTO visitors(workspace_id,site_id) VALUES ($1,$2) RETURNING id",
      [actor.workspaceId, site],
    )
  ).rows[0].id as string;
  const cid = randomUUID(),
    mid = randomUUID(),
    aid = randomUUID();
  await withTenant(box.sourceRoot, actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO conversations(id,workspace_id,site_id,visitor_id) VALUES ($1,$2,$3,$4)",
      [cid, actor.workspaceId, site, visitor],
    );
    await tx.query(
      "INSERT INTO messages(id,workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id) VALUES ($1,$2,$3,$4,1,1,'visitor','erase me',$5)",
      [mid, actor.workspaceId, site, cid, randomUUID()],
    );
    await tx.query(
      "INSERT INTO attachments(id,workspace_id,site_id,visitor_id,uploader_scope,conversation_id,message_id,ordinal,state,declared_mime,mime,quarantine_key,ready_key,byte_size) VALUES($1,$2,$3,$4,'visitor',$5,$6,0,'ready','image/png','image/png',$7,$7,$8)",
      [
        aid,
        actor.workspaceId,
        site,
        visitor,
        cid,
        mid,
        `${aid}.png`,
        image.length,
      ],
    );
  });
  await book.storage.put(`${aid}.png`, image, "image/png");
  const service = new PrivacyService(
    box.sourceTenant,
    book.storage,
    book.store,
    { queue: { async deleteEvent() {} }, hashingKey: config.hashingKey },
  );
  try {
    const column = await box.sourceRoot.query(
      "SELECT data_type FROM information_schema.columns WHERE table_schema='public' AND table_name='account' AND column_name='userId'",
    );
    expect(column.rows[0].data_type).toBe("text");
    const job = await service.requestDeletion(actor, {
      kind: "visitor",
      id: visitor,
    });
    expect(["preparing", "queued"]).toContain(job.state);
    expect(
      await service.jobForAccount({ userId: actor.userId }, job.id),
    ).toMatchObject({ id: job.id, state: job.state });
    const requiredFrom = new Date().toISOString();
    const file = join(root, `${randomUUID()}.dump`);
    await box.operations(box.sourceDb).dump(file);
    expect(
      await n(
        box.sourceRoot,
        "SELECT count(*)::int n FROM messages WHERE id=$1",
        [mid],
      ),
    ).toBe(1);
    for (let k = 0; k < 40; k++) {
      await service.tick(box.sourceJobs);
      if (
        (await service.jobForAccount({ userId: actor.userId }, job.id))
          .state === "completed"
      )
        break;
    }
    expect(
      await n(
        box.sourceRoot,
        "SELECT count(*)::int n FROM visitors WHERE id=$1",
        [visitor],
      ),
    ).toBe(0);
    await box.operations(box.targetDb).restore(file);
    await book.storage.put(`${aid}.png`, image, "image/png");
    expect(
      await n(
        box.targetRoot,
        "SELECT count(*)::int n FROM messages WHERE id=$1",
        [mid],
      ),
    ).toBe(1);
    const live = new PrivacyService(
      box.targetTenant,
      book.storage,
      book.store,
      { queue: { async deleteEvent() {} }, hashingKey: config.hashingKey },
    );
    const pin = await pinOf(book.store, requiredFrom);
    expect(pin.expectedOriginId).toBe(book.originId);
    const first = await live.replay(box.targetJobs, pin);
    expect(first.pending_jobs).toBe(0);
    expect(first).toMatchObject({
      ledger_id: pin.expectedLedgerId,
      origin_id: book.originId,
      cursor: pin.through.cursor,
      digest: pin.through.digest,
    });
    expect(
      await n(
        box.targetRoot,
        "SELECT count(*)::int n FROM visitors WHERE id=$1",
        [visitor],
      ),
    ).toBe(0);
    expect(
      await n(
        box.targetRoot,
        "SELECT count(*)::int n FROM messages WHERE conversation_id=$1",
        [cid],
      ),
    ).toBe(0);
    expect(
      await n(
        box.targetRoot,
        "SELECT count(*)::int n FROM attachments WHERE id=$1",
        [aid],
      ),
    ).toBe(0);
    const jobs = await n(
      box.targetRoot,
      "SELECT count(*)::int n FROM privacy_jobs",
      [],
    );
    const second = await live.replay(box.targetJobs, pin);
    expect(second).toMatchObject({
      pending_jobs: 0,
      cursor: first.cursor,
      digest: first.digest,
    });
    expect(
      await n(box.targetRoot, "SELECT count(*)::int n FROM privacy_jobs", []),
    ).toBe(jobs);
    expect(
      await n(
        box.targetRoot,
        "SELECT count(*)::int n FROM privacy_jobs WHERE state IN ('queued','preparing')",
        [],
      ),
    ).toBe(0);
    await live.stop();

    expect((await admin.query("SELECT 1 AS ok")).rows[0].ok).toBe(1);
  } finally {
    await finishOwned([() => service.stop()], () => box.drop());
  }
}, 60_000);

test("replayed range hash blocks the same command uuid after an old snapshot", async () => {
  const box = await pair("rng"),
    book = await ledger();
  const actor = await owner(box.sourceRoot);
  const site = await new WorkspacesService(box.sourceTenant).createSite(actor, {
    name: "Hash",
    origin: "http://hash.test",
  });
  const visitors = new VisitorService(box.sourceTenant, box.sourceAuth, config);
  const session = await visitors.createSession(
    site.public_key,
    "http://hash.test",
  );
  const visitor = await visitors.authenticate(session.token);
  const chat = new ConversationsService(box.sourceTenant, {
    hashingKey: config.hashingKey,
  });
  const first = await chat.createConversation(
    visitor,
    {
      first_message: {
        body: "current",
        client_message_id: randomUUID(),
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  const cid = first.conversation.id;
  await box.sourceRoot.query(
    "UPDATE contacts SET email='a@b.c' WHERE visitor_id=$1",
    [visitor.visitorId],
  );
  const requiredFrom = new Date().toISOString();
  const file = join(root, `${randomUUID()}.dump`);
  await box.operations(box.sourceDb).dump(file);
  const key = randomUUID();
  await chat.sendMessage(visitor, cid, {
    body: "aged",
    client_message_id: key,
    attachment_ids: [],
  });
  await box.sourceRoot.query(
    "UPDATE messages SET created_at = now() - interval '400 days' WHERE client_message_id=$1",
    [key],
  );
  const sourcePrivacy = new PrivacyService(
    box.sourceTenant,
    book.storage,
    book.store,
    { queue: { async deleteEvent() {} }, hashingKey: config.hashingKey },
  );
  const retention = new RetentionService(box.sourceTenant, sourcePrivacy, {
    hashingKey: config.hashingKey,
  });
  for (let i = 0; i < 3; i++) {
    await retention.tick(box.sourceJobs);
    await sourcePrivacy.tick(box.sourceJobs);
  }
  await retention.stop();
  await sourcePrivacy.stop();
  expect(
    await n(
      box.sourceRoot,
      "SELECT count(*)::int n FROM messages WHERE client_message_id=$1",
      [key],
    ),
  ).toBe(0);
  const digest = deletedCommandHash(config.hashingKey, {
    workspaceId: actor.workspaceId,
    command: "message.send",
    conversationId: cid,
    actorScope: `visitor:${visitor.visitorId}`,
    key,
  });
  let carried = false;
  const head = await book.store.coverage();
  for await (const record of book.store.records({
    through: head.head.cursor,
  })) {
    if (record.intent.deleted_command_hashes.includes(digest)) carried = true;
  }
  expect(carried ? digest : "").toBe(digest);
  await box.operations(box.targetDb).restore(file);
  expect(
    await n(
      box.targetRoot,
      "SELECT count(*)::int n FROM deleted_command_keys WHERE workspace_id=$1",
      [actor.workspaceId],
    ),
  ).toBe(0);
  const live = new PrivacyService(box.targetTenant, book.storage, book.store, {
    queue: { async deleteEvent() {} },
    hashingKey: config.hashingKey,
  });
  try {
    const pin = await pinOf(book.store, requiredFrom);
    expect(pin.expectedOriginId).toBe(head.origin_id);
    const receipt = await live.replay(box.targetJobs, pin);
    expect(receipt.pending_jobs).toBe(0);
    expect(
      (
        await box.targetRoot.query(
          "SELECT digest FROM deleted_command_keys WHERE workspace_id=$1",
          [actor.workspaceId],
        )
      ).rows.map((row) => row.digest),
    ).toContain(digest);
    const again = await new VisitorService(
      box.targetTenant,
      box.targetAuth,
      config,
    ).authenticate(session.token);
    const targetChat = new ConversationsService(box.targetTenant, {
      hashingKey: config.hashingKey,
    });
    await expect(
      targetChat.sendMessage(again, cid, {
        body: "must not return",
        client_message_id: key,
        attachment_ids: [],
      }),
    ).rejects.toMatchObject({ code: "CONTENT_DELETED", status: 410 });
    expect(
      (
        await box.targetRoot.query(
          "SELECT body FROM messages WHERE conversation_id=$1 ORDER BY seq",
          [cid],
        )
      ).rows.map((row) => row.body),
    ).toEqual(["current"]);
    expect(
      await n(
        box.targetRoot,
        "SELECT count(*)::int n FROM contacts WHERE visitor_id=$1",
        [visitor.visitorId],
      ),
    ).toBe(1);
  } finally {
    await finishOwned([() => live.stop()], () => box.drop());
  }
}, 60_000);

test("replay rejects a foreign origin or digest before any purge receipt", async () => {
  const box = await pair("bad"),
    book = await ledger();
  const actor = await owner(box.sourceRoot);
  const site = (
    await box.sourceRoot.query(
      "INSERT INTO sites(workspace_id,name) VALUES ($1,'Privacy') RETURNING id",
      [actor.workspaceId],
    )
  ).rows[0].id as string;
  const visitor = (
    await box.sourceRoot.query(
      "INSERT INTO visitors(workspace_id,site_id) VALUES ($1,$2) RETURNING id",
      [actor.workspaceId, site],
    )
  ).rows[0].id as string;
  const cid = randomUUID();
  await withTenant(box.sourceRoot, actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO conversations(id,workspace_id,site_id,visitor_id) VALUES ($1,$2,$3,$4)",
      [cid, actor.workspaceId, site, visitor],
    );
    await tx.query(
      "INSERT INTO messages(id,workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id) VALUES ($1,$2,$3,$4,1,1,'visitor','keep',$5)",
      [randomUUID(), actor.workspaceId, site, cid, randomUUID()],
    );
  });
  const service = new PrivacyService(
    box.sourceTenant,
    book.storage,
    book.store,
    { queue: { async deleteEvent() {} }, hashingKey: config.hashingKey },
  );
  try {
    const job = await service.requestDeletion(actor, {
      kind: "visitor",
      id: visitor,
    });
    const pin = await pinOf(book.store, new Date().toISOString());
    await expect(
      service.replay(box.sourceJobs, {
        ...pin,
        expectedOriginId: randomUUID(),
      }),
    ).rejects.toHaveProperty("code");
    await expect(
      service.replay(box.sourceJobs, {
        ...pin,
        through: { cursor: pin.through.cursor, digest: "0".repeat(64) },
      }),
    ).rejects.toHaveProperty("code");
    expect(
      (
        await box.sourceRoot.query(
          "SELECT state FROM privacy_jobs WHERE id=$1",
          [job.id],
        )
      ).rows[0].state,
    ).toBe(job.state);
    expect(
      await n(
        box.sourceRoot,
        "SELECT count(*)::int n FROM messages WHERE conversation_id=$1",
        [cid],
      ),
    ).toBe(1);
    expect(
      await n(
        box.sourceRoot,
        "SELECT count(*)::int n FROM privacy_jobs WHERE state='completed'",
        [],
      ),
    ).toBe(0);
  } finally {
    await finishOwned([() => service.stop()], () => box.drop());
  }
}, 60_000);
