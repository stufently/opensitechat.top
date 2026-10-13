import { afterAll, beforeAll, expect, test } from "vitest";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Pool, type PoolClient } from "pg";
import { testConfig } from "../../packages/test-support/src/config.js";
import { migrate } from "../../packages/db/src/migrate.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
import {
  enrollLocalTombstoneStore,
  LocalTombstoneStore,
} from "../../packages/adapters/src/privacy/tombstones.js";
import {
  PostgresOperations,
  runPrivateCommand,
} from "../../scripts/operations/postgres.js";
import {
  acquireMigrationRetirement,
  journalAnchor,
  readRetirementBinding,
  replayIndependentJournal,
  retirementStale,
  writeRetirementBinding,
  type OwnedJournalView,
} from "../../scripts/operations/privacy-operations.js";
import {
  createInstallation,
  OwnedProcessRuntime,
  privateFile,
  readQuiescenceProof,
} from "../../scripts/operations/runtime.js";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { runPrivacyOperator } from "../../apps/api/src/cli/privacy-operations.js";
import { resumeOperations } from "../../apps/api/src/cli/setup.js";
import {
  readOperationsState,
  writeOperationsState,
} from "../../packages/contracts/src/operations.js";
import type { Installation } from "../../scripts/operations/runtime.js";

const config = testConfig();
const exec = promisify(execFile);
const name = `osc-privops-${randomUUID()}`;
const password = randomUUID().replaceAll("-", "");
const roles = ["osc_tenant", "osc_auth", "osc_job", "osc_realtime"];
const kept = "2020-01-01T00:00:00.000Z";
let root: string,
  admin: Pool,
  port: string,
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
        ...args.map((item) => (item === "service=osc_operations" ? db : item)),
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
  root = await mkdtemp("/var/tmp/osc-privacy-ops-");
  await writeFile(
    join(root, "postgres.env"),
    `POSTGRES_PASSWORD=${password}\n`,
    {
      mode: 0o600,
    },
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
    } catch (error) {
      if (i > 100) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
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
  return `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

async function pair(label: string) {
  const sourceDb = id(label);
  const targetDb = id(`${label}t`);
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
    url(sourceDb, "osc_auth"),
    url(targetDb, "osc_auth"),
  ].map((connectionString) => openPool({ connectionString, max: 2 }));
  const operations = new Map<string, PostgresOperations>();
  const operationsFor = (db: string) => {
    if (db !== sourceDb && db !== targetDb)
      throw new Error(`refusing unmanaged operations pool for ${db}`);
    let existing = operations.get(db);
    if (!existing) {
      existing = makeOperations(db);
      operations.set(db, existing);
    }
    return existing;
  };
  return {
    sourceDb,
    targetDb,
    sourceRoot: pools[0]!,
    sourceTenant: pools[1]!,
    sourceJobs: pools[2]!,
    targetRoot: pools[3]!,
    targetTenant: pools[4]!,
    targetJobs: pools[5]!,
    sourceAuth: pools[6]!,
    targetAuth: pools[7]!,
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
  const directory = join(root, originId, "journal");
  const backupDirectory = join(root, originId, "mirror");
  const files = join(root, originId, "files");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(backupDirectory, { recursive: true, mode: 0o700 });
  await mkdir(files, { recursive: true, mode: 0o700 });
  const coverage = await enrollLocalTombstoneStore({
    directory,
    backupDirectory,
    originId,
    retainedFrom: kept,
  });
  return {
    originId,
    ledgerId: coverage.ledger_id,
    directory,
    backupDirectory,
    files,
    store: new LocalTombstoneStore({ directory, backupDirectory, originId }),
    storage: new LocalStorage(files),
  };
}

async function claimInstallation(
  pool: Pool,
  ownerId: string,
  workspaceId: string,
) {
  const columns = await pool.query(
    "SELECT column_name, is_nullable, column_default, data_type FROM information_schema.columns WHERE table_schema='public' AND table_name='installation'",
  );
  const known = new Map(
    columns.rows.map((row) => [row.column_name as string, row]),
  );
  if (!known.has("id") || !known.has("owner_id") || !known.has("workspace_id"))
    throw new Error(`installation columns: ${[...known.keys()].join(",")}`);
  const fields = ["id", "owner_id", "workspace_id"];
  const values: unknown[] = [1, ownerId, workspaceId];
  const add = (name: string, value: unknown) => {
    if (!known.has(name) || fields.includes(name)) return;
    fields.push(name);
    values.push(value);
  };
  add("created_at", new Date().toISOString());
  add("claim", workspaceId);
  for (const [name, column] of known) {
    if (
      fields.includes(name) ||
      column.is_nullable === "YES" ||
      column.column_default
    )
      continue;
    const type = String(column.data_type);
    if (type === "uuid") add(name, randomUUID());
    else if (type.includes("timestamp")) add(name, new Date().toISOString());
    else if (type === "boolean") add(name, false);
    else if (type === "text" || type.includes("char")) add(name, "operator");
    else
      throw new Error(`installation column ${name} (${type}) has no default`);
  }
  await pool.query(
    `INSERT INTO installation (${fields.map((field) => `"${field}"`).join(",")}) VALUES (${fields
      .map((_, index) => `$${index + 1}`)
      .join(",")})`,
    values,
  );
}

async function owner(pool: Pool, label = "Owner") {
  const userId = randomUUID();
  const workspaceId = randomUUID();
  const membershipId = randomUUID();
  await pool.query(
    `INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$1||'@test.invalid',true,now(),now())`,
    [userId, label],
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
    `INSERT INTO account (id,"userId","accountId","providerId",password) VALUES ($1,$2,$2,'credential',$3)`,
    [randomUUID(), userId, `pw-${userId}`],
  );
  await claimInstallation(pool, userId, workspaceId);
  return {
    kind: "member" as const,
    userId,
    workspaceId,
    membershipId,
    role: "owner" as const,
  };
}

function installation(prefix: string): Installation {
  return {
    schema_version: 1,
    installation_id: randomUUID(),
    project: prefix,
    image: `opensitechat@sha256:${"ab".repeat(32)}`,
    public_url: "https://ops.example",
    storage: "local",
    created_at: new Date().toISOString(),
  };
}

async function lease(prefix: string) {
  const directory = join(root, `${prefix}-${randomUUID()}`);
  await mkdir(join(directory, "operations"), { recursive: true, mode: 0o700 });
  const runtime = await OwnedProcessRuntime.open({
    directory,
    installation: installation(prefix),
  });
  return runtime;
}

function envFor(
  box: Awaited<ReturnType<typeof pair>>,
  book: Awaited<ReturnType<typeof ledger>>,
  sourceProof: string,
  targetProof: string,
  sourceNonce: string,
  targetNonce: string,
  sourceId: string,
  targetId: string,
) {
  return {
    APP_MODE: "selfhosted",
    PUBLIC_URL: "https://ops.example",
    WIDGET_URL: "https://ops.example",
    DATABASE_URL: url(box.targetDb, "osc_tenant"),
    AUTH_DATABASE_URL: url(box.targetDb, "osc_auth"),
    JOB_DATABASE_URL: url(box.targetDb, "osc_job"),
    REALTIME_DATABASE_URL: url(box.targetDb, "osc_realtime"),
    AUTH_SECRET: "a".repeat(48),
    CREDENTIAL_MASTER_KEY: "b".repeat(48),
    SESSION_HASH_KEY: config.hashingKey,
    SETUP_TOKEN: "c".repeat(48),
    STORAGE_PATH: book.files,
    PRIVACY_JOURNAL_PATH: book.directory,
    PRIVACY_JOURNAL_MIRROR_PATH: book.backupDirectory,
    PRIVACY_ORIGIN_ID: book.originId,
    PRIVACY_LEDGER_ID: book.ledgerId,
    PRIVACY_REQUIRED_FROM: kept,
    OSC_SOURCE_QUIESCENCE_FILE: sourceProof,
    OSC_TARGET_QUIESCENCE_FILE: targetProof,
    OSC_SOURCE_QUIESCENCE_NONCE: sourceNonce,
    OSC_TARGET_QUIESCENCE_NONCE: targetNonce,
    OSC_SOURCE_INSTALLATION_ID: sourceId,
    OSC_TARGET_INSTALLATION_ID: targetId,
  };
}

async function ownedJournal(
  book: Awaited<ReturnType<typeof ledger>>,
  source: OwnedProcessRuntime,
  target: OwnedProcessRuntime,
): Promise<OwnedJournalView> {
  const sourceProof = await readQuiescenceProof(source.directory);
  const targetProof = await readQuiescenceProof(target.directory);
  const result = await runPrivacyOperator(
    ["journal"],
    envFor(
      {
        targetDb: "unused",
      } as Awaited<ReturnType<typeof pair>>,
      book,
      join(source.directory, "operations", "writer-quiescence.json"),
      join(target.directory, "operations", "writer-quiescence.json"),
      sourceProof.nonce,
      targetProof.nonce,
      sourceProof.installation_id,
      targetProof.installation_id,
    ),
  );
  if (result.operation !== "journal") throw new Error("VERIFICATION_FAILED");
  return result;
}

function asReplay(result: Awaited<ReturnType<typeof runPrivacyOperator>>): {
  ledger_id: string;
  origin_id: string;
  cursor: string;
  digest: string;
  pending_jobs: 0;
} {
  if (result.operation !== "replay") throw new Error("VERIFICATION_FAILED");
  return {
    ledger_id: result.ledger_id,
    origin_id: result.origin_id,
    cursor: result.cursor,
    digest: result.digest,
    pending_jobs: 0,
  };
}

async function replay(
  box: Awaited<ReturnType<typeof pair>>,
  book: Awaited<ReturnType<typeof ledger>>,
) {
  const source = await lease("srcops");
  const target = await lease("tgtops");
  try {
    const pins = {
      hostJournal: book.directory,
      hostMirror: book.backupDirectory,
      originId: book.originId,
      ledgerId: book.ledgerId,
      requiredFrom: kept,
    };
    const receipt = await replayIndependentJournal({
      source,
      target,
      pins,
      forbiddenRoots: [join(root, "archive-staging")],
      execute: async (request) => {
        const result = await runPrivacyOperator(
          ["replay"],
          envFor(
            box,
            book,
            join(source.directory, "operations", "writer-quiescence.json"),
            join(target.directory, "operations", "writer-quiescence.json"),
            request.sourceProof.nonce,
            request.targetProof.nonce,
            request.sourceProof.installation_id,
            request.targetProof.installation_id,
          ),
        );
        return asReplay(result);
      },
    });
    expect(receipt.pending_jobs).toBe(0);
    const retirement = await writeRetirementBinding(
      join(target.directory, "operations", "retirement.json"),
      [source.directory, join(root, "archive-staging")],
      {
        sourceInstallationId: source.installation.installation_id,
        sourceWorkspaceId: randomUUID(),
        targetWorkspaceId: randomUUID(),
        archiveHash: "ab".repeat(32),
        pins,
        head: receipt,
      },
    );
    const migrations = await box.operations(box.targetDb).migrations();
    await box.operations(box.targetDb).verify(
      migrations,
      true,
      journalAnchor(pins, receipt, () => ownedJournal(book, source, target)),
    );
    return { source, target, pins, receipt, retirement };
  } catch (error) {
    await source.close();
    await target.close();
    throw error;
  }
}

test("restore anchor accepts a null requester after transfer, and resume reapplies the tail", async () => {
  const box = await pair("anch");
  const book = await ledger();
  const actor = await owner(box.sourceRoot);
  const keptRow = (
    await box.sourceRoot.query(
      "SELECT owner_id, workspace_id, created_at FROM installation WHERE id=1",
    )
  ).rows[0];
  const site = (
    await box.sourceRoot.query(
      "INSERT INTO sites(workspace_id,name) VALUES ($1,'Tail') RETURNING id",
      [actor.workspaceId],
    )
  ).rows[0].id as string;
  const visitor = (
    await box.sourceRoot.query(
      "INSERT INTO visitors(workspace_id,site_id) VALUES ($1,$2) RETURNING id",
      [actor.workspaceId, site],
    )
  ).rows[0].id as string;
  const otherWorkspace = randomUUID();
  const otherUser = randomUUID();
  const otherMember = randomUUID();
  await box.sourceRoot.query(
    `INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,'Other',$1||'@test.invalid',true,now(),now())`,
    [otherUser],
  );
  await box.sourceRoot.query(
    "INSERT INTO workspaces(id,name,mode) VALUES ($1,'Other','selfhosted')",
    [otherWorkspace],
  );
  await box.sourceRoot.query(
    "INSERT INTO memberships(id,workspace_id,user_id,role) VALUES ($1,$2,$3,'owner')",
    [otherMember, otherWorkspace, otherUser],
  );
  const otherSite = (
    await box.sourceRoot.query(
      "INSERT INTO sites(workspace_id,name) VALUES ($1,'Other') RETURNING id",
      [otherWorkspace],
    )
  ).rows[0].id as string;
  const otherVisitor = (
    await box.sourceRoot.query(
      "INSERT INTO visitors(workspace_id,site_id) VALUES ($1,$2) RETURNING id",
      [otherWorkspace, otherSite],
    )
  ).rows[0].id as string;
  const dump = join(root, `${randomUUID()}.dump`);
  await box.operations(box.sourceDb).dump(dump);
  const next = randomUUID();
  await box.sourceRoot.query(
    `INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,'Next',$1||'@test.invalid',true,now(),now())`,
    [next],
  );
  await box.sourceRoot.query(
    `INSERT INTO account (id,"userId","accountId","providerId",password) VALUES ($1,$2,$2,'credential','later')`,
    [randomUUID(), next],
  );
  await box.sourceRoot.query(
    "UPDATE memberships SET role='admin', state='active' WHERE id=$1",
    [actor.membershipId],
  );
  await box.sourceRoot.query(
    "INSERT INTO memberships(id,workspace_id,user_id,role) VALUES ($1,$2,$3,'owner')",
    [randomUUID(), actor.workspaceId, next],
  );
  const service = new PrivacyService(
    box.sourceTenant,
    book.storage,
    book.store,
    {
      queue: { async deleteEvent() {} },
      hashingKey: config.hashingKey,
    },
  );
  let played: Awaited<ReturnType<typeof replay>> | undefined;
  try {
    const absent = await box.sourceRoot.query(
      "SELECT to_regclass('public.migration_retirement') AS name",
    );
    expect(absent.rows[0].name).toBeNull();
    const job = await service.requestDeletion(
      {
        ...actor,
        userId: next,
        membershipId: (
          await box.sourceRoot.query(
            "SELECT id FROM memberships WHERE user_id=$1 AND workspace_id=$2",
            [next, actor.workspaceId],
          )
        ).rows[0].id as string,
      },
      { kind: "workspace" },
    );
    for (let attempt = 0; attempt < 40; attempt++) {
      await service.tick(box.sourceJobs);
      const state = (
        await box.sourceRoot.query(
          "SELECT state FROM privacy_jobs WHERE id=$1",
          [job.id],
        )
      ).rows[0]?.state;
      if (state === "completed") break;
    }
    expect(
      (
        await box.sourceRoot.query(
          "SELECT state, phase FROM privacy_jobs WHERE id=$1",
          [job.id],
        )
      ).rows[0],
    ).toMatchObject({ state: "completed", phase: "done" });
    await box.operations(box.targetDb).restore(dump);
    const restored = (
      await box.targetRoot.query(
        "SELECT installation.owner_id, installation.workspace_id, installation.created_at, count(privacy_jobs.id)::int AS jobs FROM installation LEFT JOIN privacy_jobs ON privacy_jobs.subject_id::text=installation.workspace_id::text WHERE installation.id=1 GROUP BY installation.owner_id, installation.workspace_id, installation.created_at",
      )
    ).rows[0];
    expect(restored.owner_id).toBe(keptRow.owner_id);
    expect(restored.workspace_id).toBe(keptRow.workspace_id);
    expect(new Date(restored.created_at).toISOString()).toBe(
      new Date(keptRow.created_at).toISOString(),
    );
    expect(Number(restored.jobs)).toBe(0);
    const migrations = await box.operations(box.targetDb).migrations();
    await box.operations(box.targetDb).verify(migrations, true);
    played = await replay(box, book);
    if (!played) throw new Error("VERIFICATION_FAILED");
    const session = played;
    const jobRow = (
      await box.targetRoot.query(
        "SELECT requester_hash, state, phase, completed_at IS NOT NULL AS done FROM privacy_jobs WHERE subject_id::text=$1",
        [actor.workspaceId],
      )
    ).rows[0];
    expect(jobRow.requester_hash).toBeNull();
    expect(jobRow).toMatchObject({
      state: "completed",
      phase: "done",
      done: true,
    });
    expect(
      (
        await box.targetRoot.query(
          "SELECT owner_id FROM installation WHERE id=1",
        )
      ).rows[0].owner_id,
    ).toBe(actor.userId);
    await expect(
      box.operations(box.targetDb).verify(migrations, true),
    ).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
    expect(retirementStale(session.retirement, session.receipt)).toBe(false);
    await session.source.startServices(["api", "worker", "proxy"]);
    await session.target.startServices(["api", "worker", "proxy"]);
    const tail = new PrivacyService(
      box.sourceTenant,
      book.storage,
      book.store,
      {
        queue: { async deleteEvent() {} },
        hashingKey: config.hashingKey,
      },
    );
    const otherActor = {
      kind: "member" as const,
      userId: otherUser,
      workspaceId: otherWorkspace,
      membershipId: otherMember,
      role: "owner" as const,
    };
    const tailJob = await tail.requestDeletion(otherActor, {
      kind: "visitor",
      id: otherVisitor,
    });
    for (let attempt = 0; attempt < 40; attempt++) {
      await tail.tick(box.sourceJobs);
      const state = (
        await box.sourceRoot.query(
          "SELECT state FROM privacy_jobs WHERE id=$1",
          [tailJob.id],
        )
      ).rows[0]?.state;
      if (state === "completed") break;
    }
    await tail.stop();
    const moved = await book.store.coverage();
    expect(retirementStale(session.retirement, moved.head)).toBe(true);
    const again = await replayIndependentJournal({
      source: session.source,
      target: session.target,
      pins: session.pins,
      forbiddenRoots: [],
      execute: async (request) =>
        asReplay(
          await runPrivacyOperator(
            ["replay"],
            envFor(
              box,
              book,
              join(
                session.source.directory,
                "operations",
                "writer-quiescence.json",
              ),
              join(
                session.target.directory,
                "operations",
                "writer-quiescence.json",
              ),
              request.sourceProof.nonce,
              request.targetProof.nonce,
              request.sourceProof.installation_id,
              request.targetProof.installation_id,
            ),
          ),
        ),
    });
    const rebound = await writeRetirementBinding(
      join(session.target.directory, "operations", "retirement.json"),
      [session.source.directory],
      {
        retirementId: session.retirement.retirement_id,
        sourceInstallationId: session.source.installation.installation_id,
        sourceWorkspaceId: session.retirement.source_workspace_id,
        targetWorkspaceId: session.retirement.target_workspace_id,
        archiveHash: session.retirement.archive_hash,
        pins: session.pins,
        head: again,
      },
    );
    expect(rebound.retirement_id).toBe(session.retirement.retirement_id);
    expect(rebound.cursor).toBe(again.cursor);
    expect(rebound.cursor).not.toBe(session.receipt.cursor);
    await box.operations(box.targetDb).verify(
      migrations,
      true,
      journalAnchor(session.pins, again, () =>
        ownedJournal(book, session.source, session.target),
      ),
    );
    expect(
      Number(
        (
          await box.targetRoot.query(
            "SELECT count(*)::int AS n FROM visitors WHERE id=$1",
            [otherVisitor],
          )
        ).rows[0].n,
      ),
    ).toBe(0);
    expect(visitor).not.toBe(otherVisitor);
  } finally {
    await finishOwned(
      [
        () => service.stop(),
        () => played?.source.close() ?? Promise.resolve(),
        () => played?.target.close() ?? Promise.resolve(),
      ],
      () => box.drop(),
    );
  }
}, 120_000);

test("lifecycle alone and a forged receipt do not satisfy the anchor", async () => {
  const box = await pair("rej");
  const book = await ledger();
  const actor = await owner(box.sourceRoot);
  const dump = join(root, `${randomUUID()}.dump`);
  await box.operations(box.sourceDb).dump(dump);
  const service = new PrivacyService(
    box.sourceTenant,
    book.storage,
    book.store,
    {
      queue: { async deleteEvent() {} },
      hashingKey: config.hashingKey,
    },
  );
  let played: Awaited<ReturnType<typeof replay>> | undefined;
  try {
    const job = await service.requestDeletion(actor, { kind: "workspace" });
    for (let attempt = 0; attempt < 40; attempt++) {
      await service.tick(box.sourceJobs);
      const state = (
        await box.sourceRoot.query(
          "SELECT state FROM privacy_jobs WHERE id=$1",
          [job.id],
        )
      ).rows[0]?.state;
      if (state === "completed") break;
    }
    await box.operations(box.targetDb).restore(dump);
    const migrations = await box.operations(box.targetDb).migrations();
    played = await replay(box, book);
    if (!played) throw new Error("VERIFICATION_FAILED");
    const session = played;
    await box.targetRoot.query(
      "UPDATE privacy_jobs SET receipt = jsonb_set(receipt, '{digest}', to_jsonb($1::text)) WHERE subject_id::text=$2",
      ["ab".repeat(32), actor.workspaceId],
    );
    await expect(
      box.operations(box.targetDb).verify(
        migrations,
        true,
        journalAnchor(session.pins, session.receipt, () =>
          ownedJournal(book, session.source, session.target),
        ),
      ),
    ).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
    await box.targetRoot.query("DELETE FROM privacy_jobs");
    await box.targetRoot.query(
      "UPDATE workspaces SET lifecycle='deleted' WHERE id=$1",
      [actor.workspaceId],
    );
    await box.targetRoot.query(
      "DELETE FROM memberships WHERE workspace_id=$1",
      [actor.workspaceId],
    );
    await expect(
      box.operations(box.targetDb).verify(
        migrations,
        true,
        journalAnchor(session.pins, session.receipt, () =>
          ownedJournal(book, session.source, session.target),
        ),
      ),
    ).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
  } finally {
    await finishOwned(
      [
        () => service.stop(),
        () => played?.source.close() ?? Promise.resolve(),
        () => played?.target.close() ?? Promise.resolve(),
      ],
      () => box.drop(),
    );
  }
}, 120_000);

test("an archive JSON file is not a retirement binding", async () => {
  const staging = join(root, "archive-staging");
  await mkdir(staging, { recursive: true, mode: 0o700 });
  const planted = join(staging, "retirement.json");
  await writeFile(planted, JSON.stringify({ stopped: true, trusted: true }), {
    mode: 0o600,
  });
  await expect(readRetirementBinding(planted, [staging])).rejects.toMatchObject(
    {
      code: "INVALID_DIRECTORY",
    },
  );
  const outside = join(root, "retirement.json");
  await writeFile(outside, JSON.stringify({ stopped: true }), { mode: 0o600 });
  await expect(readRetirementBinding(outside, [])).rejects.toMatchObject({
    code: "VERIFICATION_FAILED",
  });
});

test("a new installation without privacy flags does not enroll a journal", async () => {
  const directory = join(root, "plain-install");
  const created = await createInstallation(directory, {
    image: `opensitechat@sha256:${"cd".repeat(32)}`,
    publicUrl: "https://plain.example",
    project: "oscplain",
    appOwned: false,
  });
  const env = await privateFile(join(directory, ".env"));
  expect(env.includes("PRIVACY_ORIGIN_ID=")).toBe(false);
  expect(env.includes("PRIVACY_LEDGER_ID=")).toBe(false);
  expect(created.storage).toBe("local");
});

test("migration retirement fences the source after quiescence is gone", async () => {
  const book = await ledger();
  const source = await lease("retsrc");
  const target = await lease("rettgt");
  try {
    await source.stopWriters();
    await target.stopWriters();
    const pins = {
      hostJournal: book.directory,
      hostMirror: book.backupDirectory,
      originId: book.originId,
      ledgerId: book.ledgerId,
      requiredFrom: kept,
    };
    const binding = await acquireMigrationRetirement({
      targetWorkspaceId: randomUUID(),
      archiveHash: "cd".repeat(32),
      source,
      sourceWorkspaceId: randomUUID(),
      pins,
      readOwned: () => ownedJournal(book, source, target),
    });
    await binding.assertCurrent();
    await expect(source.startServices([])).rejects.toMatchObject({
      code: "MIGRATION_RETIRED",
    });
    const { rm } = await import("node:fs/promises");
    await rm(join(source.directory, "operations", "writer-quiescence.json"), {
      force: true,
    });
    await expect(source.startServices(["api", "worker"])).rejects.toMatchObject(
      {
        code: "MIGRATION_RETIRED",
      },
    );
    const store = new LocalTombstoneStore({
      directory: book.directory,
      backupDirectory: book.backupDirectory,
      originId: book.originId,
    });
    await store.appendAndSync(
      {
        version: 1,
        id: randomUUID(),
        origin_id: book.originId,
        workspace_id: binding.sourceWorkspaceId,
        requested_at: new Date().toISOString(),
        subject: { kind: "workspace" },
        command_key_id: randomUUID(),
        deleted_command_hashes: [],
      },
      {},
    );
    await expect(binding.assertCurrent()).rejects.toMatchObject({
      code: "VERIFICATION_FAILED",
    });
    expect(binding.retirementId).toMatch(/^[0-9a-f-]{36}$/);
    await binding.close();
    await expect(binding.assertCurrent()).rejects.toMatchObject({
      code: "VERIFICATION_FAILED",
    });
  } finally {
    await source.close();
    await target.close();
  }
});

test("retirement binding rejects a changed target, archive, or source", async () => {
  const book = await ledger();
  const path = join(root, "retirement-negative", "retirement.json");
  const pins = {
    hostJournal: book.directory,
    hostMirror: book.backupDirectory,
    originId: book.originId,
    ledgerId: book.ledgerId,
    requiredFrom: kept,
  };
  const base = {
    sourceInstallationId: randomUUID(),
    sourceWorkspaceId: randomUUID(),
    targetWorkspaceId: randomUUID(),
    archiveHash: "ab".repeat(32),
    pins,
    head: { cursor: "1", digest: "cd".repeat(32) },
  };
  const first = await writeRetirementBinding(path, [], base);
  await expect(
    writeRetirementBinding(path, [], {
      ...base,
      targetWorkspaceId: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
  await expect(
    writeRetirementBinding(path, [], {
      ...base,
      archiveHash: "ef".repeat(32),
    }),
  ).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
  await expect(
    writeRetirementBinding(path, [], {
      ...base,
      sourceInstallationId: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
  const keptBinding = await readRetirementBinding(path, []);
  expect(keptBinding).toEqual(first);
  const link = join(root, "retirement-link.json");
  await symlink(path, link);
  await expect(writeRetirementBinding(link, [], base)).rejects.toMatchObject({
    code: "VERIFICATION_FAILED",
  });
  const realDir = join(root, "retirement-real");
  await mkdir(realDir, { mode: 0o700 });
  const parentLink = join(root, "retirement-parent-link");
  await symlink(realDir, parentLink);
  await expect(
    writeRetirementBinding(join(parentLink, "retirement.json"), [], base),
  ).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
});

test("database clearance follows privacy_requires_replay", async () => {
  const box = await pair("clr");
  const now = new Date().toISOString();
  const operationId = randomUUID();
  const path = join(root, `clearance-${randomUUID()}.json`);
  try {
    await owner(box.sourceRoot);
    const required = (
      await box.sourceRoot.query("SELECT privacy_requires_replay() AS required")
    ).rows[0]?.required;
    expect(required).toBe(false);
    await writeOperationsState(path, {
      schema_version: 1,
      installation_id: randomUUID(),
      operation_id: operationId,
      kind: "restore",
      stage: "verifying",
      started_at: now,
      updated_at: now,
    });
    await expect(
      resumeOperations(box.sourceRoot, path, { hostLockHeld: true }),
    ).rejects.toThrow("HOST_REPLAY_REQUIRED");
    await expect(
      resumeOperations(box.sourceRoot, path, {
        hostLockHeld: true,
        databaseClearance: true,
      }),
    ).resolves.toBe(operationId);
    expect((await readOperationsState(path))?.stage).toBe("idle");
    await writeOperationsState(path, {
      schema_version: 1,
      installation_id: randomUUID(),
      operation_id: operationId,
      kind: "restore",
      stage: "verifying",
      started_at: now,
      updated_at: now,
    });
    await box.sourceRoot.query(
      "UPDATE installation SET owner_id = NULL WHERE id = 1",
    );
    const flipped = (
      await box.sourceRoot.query("SELECT privacy_requires_replay() AS required")
    ).rows[0]?.required;
    if (flipped === true) {
      await expect(
        resumeOperations(box.sourceRoot, path, {
          hostLockHeld: true,
          databaseClearance: true,
        }),
      ).rejects.toThrow("VERIFICATION_FAILED");
      expect((await readOperationsState(path))?.stage).toBe("verifying");
    } else {
      expect(flipped).toBe(false);
    }
  } finally {
    await box.drop();
  }
});

test("database clearance fails closed when the function is missing", async () => {
  const bare = id("bare");
  await admin.query(`CREATE DATABASE ${bare}`);
  const pool = openPool({ connectionString: url(bare), max: 1 });
  const now = new Date().toISOString();
  const path = join(root, `missing-fn-${randomUUID()}.json`);
  try {
    await writeOperationsState(path, {
      schema_version: 1,
      installation_id: randomUUID(),
      operation_id: randomUUID(),
      kind: "restore",
      stage: "verifying",
      started_at: now,
      updated_at: now,
    });
    await expect(
      resumeOperations(pool, path, {
        hostLockHeld: true,
        databaseClearance: true,
      }),
    ).rejects.toThrow("VERIFICATION_FAILED");
    expect((await readOperationsState(path))?.stage).toBe("verifying");
  } finally {
    const errors: unknown[] = [];
    try {
      await closePool(pool);
    } catch (error) {
      errors.push(error);
    }
    try {
      await waitForNoOwnedBackends([bare]);
      await admin.query(`DROP DATABASE ${bare}`);
    } catch (error) {
      errors.push(error);
    }
    throwAggregate(errors, "bare cleanup failed");
  }
});

test("uid 0 cannot read a uid 1000 journal; the app uid can", async () => {
  const book = await ledger();
  const source = await lease("uidsrc");
  const target = await lease("uidtgt");
  const box = await pair("uid");
  const label = `oscuid${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const names = [`${label}-own`, `${label}-root`, `${label}-app`];
  const volumes = ["app", "journal", "mirror", "proofs", "files"].map(
    (name) => `${label}-${name}`,
  );
  const image =
    "node@sha256:3d27e5c11e5786e309ec3e03f93ae536eb36e6e5eb3714d5eb3300a36157add0";
  const bundle = join(root, `${label}.mjs`);
  const entry = fileURLToPath(
    new URL("../../apps/api/src/cli/privacy-operations.ts", import.meta.url),
  );
  const run = (
    user: string,
    container: string,
    sourceProof: Awaited<ReturnType<typeof readQuiescenceProof>>,
    targetProof: Awaited<ReturnType<typeof readQuiescenceProof>>,
  ) => {
    const env: Record<string, string> = {
      ...envFor(
        box,
        book,
        "/proofs/source.json",
        "/proofs/target.json",
        sourceProof.nonce,
        targetProof.nonce,
        sourceProof.installation_id,
        targetProof.installation_id,
      ),
      PRIVACY_JOURNAL_PATH: "/journal",
      PRIVACY_JOURNAL_MIRROR_PATH: "/mirror",
      STORAGE_PATH: "/files",
      PORTABILITY_SPOOL_PATH: "/proofs/unused-spool",
      LOG_LEVEL: "silent",
      MIGRATION_DATABASE_URL: url(box.targetDb),
      FROM_EMAIL: "OpenSiteChat <noreply@localhost>",
      PORT: "4000",
    };
    return exec("docker", [
      "run",
      "--rm",
      "--name",
      container,
      "--label",
      `io.opensitechat.test=${label}`,
      "--user",
      user,
      "-v",
      `${volumes[0]}:/app:ro`,
      "-v",
      `${volumes[1]}:/journal`,
      "-v",
      `${volumes[2]}:/mirror`,
      "-v",
      `${volumes[3]}:/proofs:ro`,
      "-v",
      `${volumes[4]}:/files:ro`,
      ...Object.entries(env).flatMap(([key, value]) => [
        "-e",
        `${key}=${value}`,
      ]),
      image,
      "node",
      "/app/privacy-operations.mjs",
      "journal",
    ]);
  };
  try {
    await build({
      entryPoints: [entry],
      outfile: bundle,
      bundle: true,
      platform: "node",
      target: "node24",
      format: "esm",
      external: ["pg-native"],
      banner: {
        js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
      },
    });
    await source.stopWriters();
    await target.stopWriters();
    const sourceProof = await readQuiescenceProof(source.directory);
    const targetProof = await readQuiescenceProof(target.directory);
    for (const volume of volumes) {
      await exec("docker", [
        "volume",
        "create",
        "--label",
        `io.opensitechat.test=${label}`,
        volume,
      ]);
    }
    await exec("docker", [
      "run",
      "--rm",
      "--name",
      names[0]!,
      "--label",
      `io.opensitechat.test=${label}`,
      "--user",
      "0",
      "-v",
      `${book.directory}:/from-journal:ro`,
      "-v",
      `${book.backupDirectory}:/from-mirror:ro`,
      "-v",
      `${join(source.directory, "operations", "writer-quiescence.json")}:/from-proofs/source.json:ro`,
      "-v",
      `${join(target.directory, "operations", "writer-quiescence.json")}:/from-proofs/target.json:ro`,
      "-v",
      `${bundle}:/bundle/privacy-operations.mjs:ro`,
      "-v",
      `${volumes[0]}:/app`,
      "-v",
      `${volumes[1]}:/journal`,
      "-v",
      `${volumes[2]}:/mirror`,
      "-v",
      `${volumes[3]}:/proofs`,
      "-v",
      `${volumes[4]}:/files`,
      image,
      "sh",
      "-c",
      "cp -a /from-journal/. /journal/ && cp -a /from-mirror/. /mirror/ && cp /from-proofs/source.json /proofs/source.json && cp /from-proofs/target.json /proofs/target.json && cp /bundle/privacy-operations.mjs /app/privacy-operations.mjs && chown -R 1000:1000 /journal /mirror /proofs /files /app && chmod -R u=rwX,go= /journal /mirror && chmod 700 /proofs /files /app && chmod 600 /proofs/source.json /proofs/target.json && chmod 500 /app/privacy-operations.mjs",
    ]);
    try {
      await run("0:0", names[1]!, sourceProof, targetProof);
      throw new Error("UID0_UNEXPECTED_SUCCESS");
    } catch (error) {
      const stderr = String(
        (error as { stderr?: string }).stderr ?? error ?? "",
      );
      expect(stderr).not.toContain("Cannot find module");
      expect(JSON.parse(stderr).code).toBe("PRIVACY_COVERAGE_UNAVAILABLE");
    }
    const { stdout } = await run(
      "1000:1000",
      names[2]!,
      sourceProof,
      targetProof,
    );
    const parsed = JSON.parse(stdout) as OwnedJournalView & {
      operation: string;
    };
    expect(parsed.operation).toBe("journal");
    expect(parsed.ledger_id).toBe(book.ledgerId);
  } finally {
    const errors: unknown[] = [];
    try {
      await finishOwned([() => source.close(), () => target.close()], () =>
        box.drop(),
      );
    } catch (error) {
      errors.push(error);
    }
    try {
      const listed = await exec("docker", [
        "ps",
        "-aq",
        "--filter",
        `label=io.opensitechat.test=${label}`,
      ]);
      const ids = listed.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      if (ids.length) await exec("docker", ["rm", "--force", ...ids]);
    } catch (error) {
      errors.push(error);
    }
    try {
      const listed = await exec("docker", [
        "volume",
        "ls",
        "-q",
        "--filter",
        `label=io.opensitechat.test=${label}`,
      ]);
      const ids = listed.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      if (ids.length) await exec("docker", ["volume", "rm", "--force", ...ids]);
    } catch (error) {
      errors.push(error);
    }
    throwAggregate(errors, "uid fixture cleanup failed");
  }
});
