import { afterAll, beforeAll, expect, test, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { applySetCookies } from "better-auth/cookies";
import { randomUUID } from "node:crypto";
import { chmod, cp, mkdtemp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  DomainError,
  type Member,
} from "../../packages/contracts/src/common.js";
import type { AppConfig } from "../../packages/contracts/src/config.js";
import {
  writeOperationsState,
  type OperationsState,
} from "../../packages/contracts/src/operations.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { buildApp } from "../../apps/api/src/app.js";
import { Pool } from "pg";
import { createPrivacyRuntime } from "../../apps/api/src/privacy-runtime.js";
import { PrivacyQueueCleaner } from "../../packages/adapters/src/privacy/queue.js";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
import { S3Storage } from "../../packages/adapters/src/storage/s3.js";
import {
  CompositeStoragePort,
  PortabilitySpoolStorage,
} from "../../packages/adapters/src/storage/portability-spool.js";
import {
  enrollLocalTombstoneStore,
  LocalTombstoneStore,
} from "../../packages/adapters/src/privacy/tombstones.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";
import { RetentionService } from "../../packages/domain/src/privacy/retention.js";
import { commandKeyId } from "../../packages/domain/src/privacy/tombstones.js";
import type { TombstoneIntent } from "../../packages/domain/src/ports/tombstones.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";

const db = attachmentDatabase();
const password = "Strong-fixture-password!42";
const retainedFrom = "2020-01-01T00:00:00.000Z";

type PrivacyJournalConfig = {
  directory: string;
  backupDirectory: string;
  originId: string;
  ledgerId: string;
  requiredFrom: string;
};

type RuntimeConfig = AppConfig & {
  privacyJournal?: PrivacyJournalConfig;
  runtimeOriginId?: string;
};

let root: string;

beforeAll(async () => {
  await db.start();
  root = await mkdtemp("/var/tmp/privacy-runtime-");
  await chmod(root, 0o700);
});

afterAll(async () => {
  await db.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

function runtimeConfig(
  storagePath: string,
  journal?: PrivacyJournalConfig,
  extra: Partial<RuntimeConfig> = {},
): RuntimeConfig {
  return {
    ...db.config,
    storagePath,
    ...(journal
      ? { privacyJournal: journal, runtimeOriginId: journal.originId }
      : {}),
    ...extra,
  } as RuntimeConfig;
}

function rejectionText(error: unknown) {
  if (error instanceof DomainError) return `${error.code} ${error.message}`;
  if (error instanceof Error) return error.message;
  return String(error);
}

async function privateDir(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
}

async function enrollJournal(scope: string): Promise<PrivacyJournalConfig> {
  const directory = join(root, scope, "journal");
  const backupDirectory = join(root, scope, "mirror");
  await privateDir(join(root, scope));
  await privateDir(directory);
  await privateDir(backupDirectory);
  const originId = randomUUID();
  await enrollLocalTombstoneStore({
    directory,
    backupDirectory,
    originId,
    retainedFrom,
  });
  const coverage = await new LocalTombstoneStore({
    directory,
    backupDirectory,
    originId,
  }).coverage();
  return {
    directory,
    backupDirectory,
    originId,
    ledgerId: coverage.ledger_id,
    requiredFrom: coverage.retained_from,
  };
}

async function journalFingerprint(directory: string) {
  const names = (await readdir(directory)).sort();
  const parts: string[] = [];
  for (const name of names) {
    const info = await stat(join(directory, name));
    if (info.isFile()) parts.push(`${name}:${info.size}:${info.mtimeMs}`);
  }
  return parts.join("|");
}

async function withApp<T>(
  config: RuntimeConfig,
  use: (app: FastifyInstance) => Promise<T>,
): Promise<T> {
  let app: FastifyInstance | undefined;
  try {
    app = await buildApp(config, new Map());
    return await use(app);
  } finally {
    await app?.close();
  }
}

async function rejectedStartup(config: RuntimeConfig) {
  let app: FastifyInstance | undefined;
  try {
    app = await buildApp(config, new Map());
  } catch (error) {
    await app?.close();
    return error;
  }
  await app.close();
  throw new Error("privacy startup downgraded");
}

async function owner() {
  return (await db.member("owner")).actor;
}

async function openedVisitor(member: Member) {
  const site = await new WorkspacesService(db.pool).createSite(member, {
    name: "Privacy runtime",
    origin: db.config.publicUrl,
  });
  const visitors = new VisitorService(db.pool, db.auth, db.config);
  const session = await visitors.createSession(
    site.public_key,
    db.config.publicUrl,
  );
  const visitor = await visitors.authenticate(session.token);
  return visitor;
}

async function login(app: FastifyInstance, actor: Member) {
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [actor.userId])
  ).rows[0].email as string;
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin: db.config.publicUrl },
    payload: { email, password },
  });
  expect(response.statusCode).toBe(200);
  const headers = new Headers();
  applySetCookies(headers, response.headers["set-cookie"] as string[]);
  return { cookie: headers.get("cookie")!, origin: db.config.publicUrl };
}

function cookieHeaders(cookie: string): Record<string, string> {
  return { cookie, origin: db.config.publicUrl };
}

function errorCode(response: { json: () => unknown }) {
  const body = response.json() as { error?: { code?: string } };
  return body.error?.code;
}

async function visitorRow(visitorId: string) {
  return (
    await db.root.query("SELECT id, deleted_at FROM visitors WHERE id=$1", [
      visitorId,
    ])
  ).rows[0] as { id: string; deleted_at: Date | null };
}

test("absent journal with no history still serves the app and refuses deletion before any barrier", async () => {
  const actor = await owner();
  const visitor = await openedVisitor(actor);
  const original = await visitorRow(visitor.visitorId);
  expect(original.deleted_at).toBeNull();
  const config = runtimeConfig(join(root, "absent"));
  await privateDir(join(root, "absent"));
  await withApp(config, async (app) => {
    expect((await app.inject("/health/live")).statusCode).toBe(200);
    const setup = await app.inject("/api/v1/setup");
    expect(setup.statusCode).toBe(200);
    const headers = await login(app, actor);
    const retention = await app.inject({
      url: `/api/v1/workspaces/${actor.workspaceId}/retention`,
      headers: cookieHeaders(headers.cookie),
    });
    expect(retention.statusCode).toBe(200);
    expect(retention.json()).toMatchObject({ available: false });
    const denied = await app.inject({
      method: "DELETE",
      url: `/api/v1/workspaces/${actor.workspaceId}/visitors/${visitor.visitorId}`,
      headers: cookieHeaders(headers.cookie),
      payload: { password },
    });
    expect(denied.statusCode).toBe(503);
    expect(errorCode(denied)).toBe("PRIVACY_UNAVAILABLE");
  });
  expect(await visitorRow(visitor.visitorId)).toEqual(original);
  expect(
    (
      await db.root.query("SELECT id FROM privacy_jobs WHERE workspace_id=$1", [
        actor.workspaceId,
      ])
    ).rowCount,
  ).toBe(0);
});

test("a wrong ledger or origin pin rejects startup and does not downgrade", async () => {
  const journal = await enrollJournal("wrong-pin");
  const wrongLedger = runtimeConfig(join(root, "wrong-pin"), {
    ...journal,
    ledgerId: randomUUID(),
  });
  const wrongOriginId = randomUUID();
  const wrongOrigin = runtimeConfig(join(root, "wrong-pin"), {
    ...journal,
    originId: wrongOriginId,
  });
  for (const config of [wrongLedger, wrongOrigin]) {
    const error = await rejectedStartup(config);
    const text = rejectionText(error);
    expect(text).toMatch(/PRIVACY_/);
    expect(text).not.toContain("PRIVACY_UNAVAILABLE");
  }
});

test("a wrong ledger pin rejects a copied source intent and leaves the victim untouched", async () => {
  const actor = await owner();
  const visitor = await openedVisitor(actor);
  const original = await visitorRow(visitor.visitorId);
  expect(original.deleted_at).toBeNull();
  const journal = await enrollJournal("wrong-pin-intent");
  const requestedAt = new Date().toISOString();
  const intent: TombstoneIntent = {
    version: 1,
    id: randomUUID(),
    origin_id: journal.originId,
    workspace_id: actor.workspaceId,
    requested_at: requestedAt,
    subject: { kind: "visitor", visitor_id: visitor.visitorId },
    command_key_id: commandKeyId(db.config.hashingKey),
    deleted_command_hashes: [],
  };
  const source = new LocalTombstoneStore({
    directory: journal.directory,
    backupDirectory: journal.backupDirectory,
    originId: journal.originId,
  });
  await source.appendAndSync(intent);
  const coverage = await source.coverage();
  expect(coverage.ledger_id).toBe(journal.ledgerId);
  expect(coverage.head.cursor).not.toBe("0");
  const copyRoot = join(root, "wrong-pin-intent-copy");
  const copyDirectory = join(copyRoot, "journal");
  const copyMirror = join(copyRoot, "mirror");
  await privateDir(copyRoot);
  await cp(journal.directory, copyDirectory, { recursive: true });
  await cp(journal.backupDirectory, copyMirror, { recursive: true });
  await chmod(copyDirectory, 0o700);
  await chmod(copyMirror, 0o700);
  const sourceFingerprint = await journalFingerprint(journal.directory);
  const copyFingerprint = await journalFingerprint(copyDirectory);
  const error = await rejectedStartup(
    runtimeConfig(join(root, "wrong-pin-intent"), {
      ...journal,
      directory: copyDirectory,
      backupDirectory: copyMirror,
      ledgerId: randomUUID(),
    }),
  );
  const text = rejectionText(error);
  expect(text).toMatch(/PRIVACY_/);
  expect(text).not.toContain("PRIVACY_UNAVAILABLE");
  expect(await visitorRow(visitor.visitorId)).toEqual(original);
  expect(
    (
      await db.root.query("SELECT id FROM privacy_jobs WHERE workspace_id=$1", [
        actor.workspaceId,
      ])
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await db.root.query(
        "SELECT digest FROM deleted_command_keys WHERE workspace_id=$1",
        [actor.workspaceId],
      )
    ).rowCount,
  ).toBe(0);
  expect(await journalFingerprint(journal.directory)).toBe(sourceFingerprint);
  expect(await journalFingerprint(copyDirectory)).toBe(copyFingerprint);
});

test("a rejected retention stop still initiates privacy stop before the cleaner", async () => {
  const journal = await enrollJournal("stop-rejection");
  const config = runtimeConfig(join(root, "stop-rejection"), journal);
  let releaseGate = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let privacyInitiated = false;
  const retentionSpy = vi
    .spyOn(RetentionService.prototype, "stop")
    .mockImplementation(() =>
      gate.then(() => {
        throw new Error("RETENTION_STOP_FAILED");
      }),
    );
  const privacyStop = PrivacyService.prototype.stop;
  const privacySpy = vi
    .spyOn(PrivacyService.prototype, "stop")
    .mockImplementation(function (this: PrivacyService) {
      privacyInitiated = true;
      return privacyStop.call(this);
    });
  const cleanerStop = PrivacyQueueCleaner.prototype.stop;
  const cleanerSpy = vi
    .spyOn(PrivacyQueueCleaner.prototype, "stop")
    .mockImplementation(function (this: PrivacyQueueCleaner) {
      return cleanerStop.call(this);
    });
  let app: FastifyInstance | undefined;
  let closing: Promise<unknown> = Promise.resolve();
  let stopError: unknown;
  try {
    app = await buildApp(config, new Map());
    const started = Date.now();
    closing = app.close();
    while (!privacyInitiated && Date.now() - started < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(retentionSpy).toHaveBeenCalledTimes(1);
    expect(privacyInitiated).toBe(true);
    expect(privacySpy).toHaveBeenCalledTimes(1);
    expect(cleanerSpy).not.toHaveBeenCalled();
  } finally {
    releaseGate();
    try {
      await closing;
    } catch (error) {
      stopError = error;
    }
    expect(cleanerSpy).toHaveBeenCalledTimes(1);
    retentionSpy.mockRestore();
    privacySpy.mockRestore();
    cleanerSpy.mockRestore();
  }
  expect(rejectionText(stopError)).toContain("RETENTION_STOP_FAILED");
});

test("a missing mirror or journal path rejects startup instead of creating a genesis ledger", async () => {
  const journal = await enrollJournal("missing-mirror");
  await rm(journal.backupDirectory, { recursive: true, force: true });
  const removedMirror = runtimeConfig(join(root, "missing-mirror"), journal);
  const absentDirectory = join(root, "never-created", "journal");
  const absentMirror = join(root, "never-created", "mirror");
  const missingPaths = runtimeConfig(join(root, "missing-mirror"), {
    ...journal,
    directory: absentDirectory,
    backupDirectory: absentMirror,
  });
  for (const config of [removedMirror, missingPaths]) {
    const error = await rejectedStartup(config);
    expect(rejectionText(error)).toMatch(/PRIVACY_|ENOENT|JOURNAL|LEDGER/);
  }
  await expect(stat(journal.backupDirectory)).rejects.toThrow();
  await expect(stat(absentDirectory)).rejects.toThrow();
  await expect(stat(absentMirror)).rejects.toThrow();
});

test("verifying maintenance reaches liveness within 3s and keeps resource APIs closed", async () => {
  const journal = await enrollJournal("maintenance");
  const statePath = join(root, "maintenance", "operations.json");
  const now = new Date().toISOString();
  const state: OperationsState = {
    schema_version: 1,
    installation_id: randomUUID(),
    operation_id: randomUUID(),
    kind: "restore",
    stage: "verifying",
    started_at: now,
    updated_at: now,
  };
  await writeOperationsState(statePath, state);
  const config = runtimeConfig(join(root, "maintenance"), journal, {
    operationsStatePath: statePath,
  });
  let app: FastifyInstance | undefined;
  const pending = buildApp(config, new Map()).then((created) => {
    app = created;
    return created;
  });
  try {
    const started = await Promise.race([
      pending,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("PRIVACY_STARTUP_BLOCKED")), 3000),
      ),
    ]);
    expect((await started.inject("/health/live")).statusCode).toBe(200);
    const resources = await Promise.all([
      started.inject("/api/v1/workspaces"),
      started.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        payload: {},
      }),
      started.inject("/api/v1/setup"),
    ]);
    for (const response of resources) {
      expect(response.statusCode).toBe(503);
      expect(errorCode(response)).toBe("MAINTENANCE");
    }
  } finally {
    await app?.close();
  }
});

test("matching journal deletion is durable across a cleaned restart and later replay is required", async () => {
  const actor = await owner();
  const journal = await enrollJournal("matching");
  const config = runtimeConfig(join(root, "matching"), journal);
  const beforeJournal = await journalFingerprint(journal.directory);
  let jobId = "";
  await withApp(config, async (app) => {
    const visitor = await openedVisitor(actor);
    const headers = await login(app, actor);
    const accepted = await app.inject({
      method: "DELETE",
      url: `/api/v1/workspaces/${actor.workspaceId}/visitors/${visitor.visitorId}`,
      headers: cookieHeaders(headers.cookie),
      payload: { password },
    });
    expect(accepted.statusCode).toBe(202);
    expect(accepted.headers["cache-control"]).toBe("no-store");
    const job = accepted.json() as { id: string; state: string };
    expect(job.state).toBe("queued");
    expect(job.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    jobId = job.id;
    const stored = (
      await db.root.query(
        "SELECT state, receipt FROM privacy_jobs WHERE id=$1",
        [job.id],
      )
    ).rows[0] as { state: string; receipt: unknown };
    expect(stored.state).toBe("queued");
    expect(stored.receipt).not.toBeNull();
    expect(JSON.stringify(accepted.json())).not.toContain(
      String(stored.receipt),
    );
    expect((await visitorRow(visitor.visitorId)).deleted_at).not.toBeNull();
    const polled = await app.inject({
      url: `/api/v1/account/deletion-jobs/${job.id}`,
      headers: cookieHeaders(headers.cookie),
    });
    expect(polled.statusCode).toBe(200);
    expect(polled.headers["cache-control"]).toBe("no-store");
    expect((polled.json() as { id: string }).id).toBe(job.id);
  });
  expect(await journalFingerprint(journal.directory)).not.toBe(beforeJournal);
  const coverage = await new LocalTombstoneStore({
    directory: journal.directory,
    backupDirectory: journal.backupDirectory,
    originId: journal.originId,
  }).coverage();
  expect(coverage.ledger_id).toBe(journal.ledgerId);

  await withApp(config, async (app) => {
    const headers = await login(app, actor);
    const polled = await app.inject({
      url: `/api/v1/account/deletion-jobs/${jobId}`,
      headers: cookieHeaders(headers.cookie),
    });
    expect(polled.statusCode).toBe(200);
    expect((polled.json() as { id: string }).id).toBe(jobId);
  });

  const replay = await rejectedStartup(
    runtimeConfig(join(root, "matching-replay")),
  );
  expect(rejectionText(replay)).toContain("PRIVACY_REPLAY_REQUIRED");
});

test("composite primary classifies attachment storage kind and does not touch a fake S3 client", async () => {
  const journal = await enrollJournal("writer-kind");
  const files = join(root, "writer-kind", "files");
  await privateDir(files);
  const jobs = new Pool({ connectionString: db.config.jobUrl });
  const sends: string[] = [];
  const s3 = new S3Storage({
    bucket: "portability-fixture",
    region: "us-east-1",
    forcePathStyle: true,
    client: {
      send() {
        sends.push("send");
        return Promise.reject(new Error("S3_IO"));
      },
    },
  });
  const localComposite = new CompositeStoragePort({
    primary: new LocalStorage(files),
    spool: new PortabilitySpoolStorage({
      root: join(root, "writer-kind", "local-spool"),
    }),
  });
  const remoteComposite = new CompositeStoragePort({
    primary: s3,
    spool: new PortabilitySpoolStorage({
      root: join(root, "writer-kind", "remote-spool"),
    }),
  });
  const blocked = () => false;
  try {
    const localRuntime = await createPrivacyRuntime(
      runtimeConfig(files, journal),
      db.pool,
      jobs,
      localComposite,
      blocked,
    );
    try {
      expect(localRuntime.writerOptions).toEqual({
        writerOriginId: journal.originId,
        storageKind: "local",
      });
    } finally {
      await localRuntime.stop();
    }
    const remoteRuntime = await createPrivacyRuntime(
      runtimeConfig(files, journal, {
        storageS3: {
          bucket: "portability-fixture",
          region: "us-east-1",
          forcePathStyle: true,
        },
      }),
      db.pool,
      jobs,
      remoteComposite,
      blocked,
    );
    try {
      expect(remoteRuntime.writerOptions).toEqual({
        writerOriginId: journal.originId,
        storageKind: "remote",
      });
      expect(sends).toEqual([]);
      expect(s3).toBeInstanceOf(S3Storage);
    } finally {
      await remoteRuntime.stop();
    }
  } finally {
    await jobs.end();
  }
});
