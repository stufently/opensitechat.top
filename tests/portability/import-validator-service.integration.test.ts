/**
 * Import validator service with real upload, ZIP, PostgreSQL and cancellation.
 * These tests exercise the real upload, spool, and PortabilityService seam.
 */
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PoolClient } from "pg";
import { expect, test } from "vitest";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
import {
  PortabilityService,
  type PortabilityJobView,
} from "../../packages/adapters/src/portability/portability-service.js";
import { SelfhostProtocolQuota } from "../../packages/adapters/src/portability/selfhost-protocol-quota.js";
import {
  CompositeStoragePort,
  PortabilitySpoolStorage,
} from "../../packages/adapters/src/storage/portability-spool.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import {
  enrollLocalTombstoneStore,
  LocalTombstoneStore,
} from "../../packages/adapters/src/privacy/tombstones.js";
import {
  loadActor,
  uploadFixtureArchive,
  withImportValidation,
  type PreparedUpload,
  type ValidationActor,
} from "./helpers/import-validation-fixture.js";

const ORIGIN = "00000000-0000-4000-8000-0000000000a1";
const REQUIRED_FROM = "2020-01-01T00:00:00.000Z";
const ARCHIVE_MAX = 67n * 1024n * 1024n;
const PRIVATE_ROOT = "/var/tmp/task14-helper-validation-service-";

type Db = Parameters<Parameters<typeof withImportValidation>[0]>[0];

type ValidationBody = {
  valid?: boolean;
  counts?: { workspace?: number };
  errors?: { code?: string }[];
  expanded_bytes?: string;
  materialized_file_bytes?: string;
};

function actorOf(actor: ValidationActor) {
  return {
    workspaceId: actor.workspaceId,
    membershipId: actor.membershipId,
    userId: actor.userId,
  };
}

function validationOf(view: PortabilityJobView): ValidationBody {
  const extra = view as unknown as { validation?: ValidationBody };
  return extra.validation ?? {};
}

async function privateDir(): Promise<string> {
  const dir = await mkdtemp(PRIVATE_ROOT);
  await chmod(dir, 0o700);
  return dir;
}

async function openService(
  db: Db,
  upload: PreparedUpload,
  directories: string[],
): Promise<PortabilityService> {
  const dir = await privateDir();
  directories.push(dir);
  const primary = join(dir, "primary");
  const journalDir = join(dir, "journal");
  const journalBackup = join(dir, "journal-backup");
  await mkdir(primary, { mode: 0o700 });
  await mkdir(journalDir, { mode: 0o700 });
  await mkdir(journalBackup, { mode: 0o700 });
  const coverage = await enrollLocalTombstoneStore({
    directory: journalDir,
    backupDirectory: journalBackup,
    originId: ORIGIN,
    retainedFrom: REQUIRED_FROM,
  });
  const storage = new CompositeStoragePort({
    primary: new LocalStorage(primary),
    spool: new PortabilitySpoolStorage({ root: upload.spoolRoot }),
  });
  const journal = new LocalTombstoneStore({
    directory: journalDir,
    backupDirectory: journalBackup,
    originId: ORIGIN,
  });
  return new PortabilityService(
    db.pool,
    db.jobs,
    storage,
    new SelfhostProtocolQuota(),
    {
      hashingKey: db.config.hashingKey,
      originId: ORIGIN,
      appVersion: "stage2-import-validator",
      journal,
      expectedLedgerId: coverage.ledger_id,
      requiredFrom: REQUIRED_FROM,
      maximumArchiveBytes: ARCHIVE_MAX,
    },
  );
}

async function uploadHold(db: Db, workspaceId: string, upload: PreparedUpload) {
  const row = await db.root.query<{
    reservation: string | null;
    object_state: string;
    bytes: string;
  }>(
    `SELECT j.quota_reservation_id::text AS reservation, o.state AS object_state, o.bytes::text AS bytes
       FROM public.portability_jobs j
       JOIN public.portability_objects o
         ON o.job_id = j.id AND o.workspace_id = j.workspace_id AND o.object_id = j.archive_ref
      WHERE j.id = $1::uuid AND j.workspace_id = $2::uuid AND j.kind = 'upload'`,
    [upload.uploadJobId, workspaceId],
  );
  return row.rows[0];
}

async function workspaceIdle(db: Db, workspaceId: string) {
  const [life, sites, imports, members, maps] = await Promise.all([
    db.root.query<{ lifecycle: string }>(
      "SELECT lifecycle FROM public.workspaces WHERE id = $1::uuid",
      [workspaceId],
    ),
    db.root.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.sites WHERE workspace_id = $1::uuid",
      [workspaceId],
    ),
    db.root.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.portability_jobs WHERE workspace_id = $1::uuid AND kind = 'import'",
      [workspaceId],
    ),
    db.root.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.memberships WHERE workspace_id = $1::uuid",
      [workspaceId],
    ),
    db.root.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.portability_idmaps WHERE workspace_id = $1::uuid",
      [workspaceId],
    ),
  ]);
  return {
    lifecycle: life.rows[0]?.lifecycle,
    sites: sites.rows[0]?.n,
    imports: imports.rows[0]?.n,
    members: members.rows[0]?.n,
    maps: maps.rows[0]?.n,
  };
}

async function publicStatus(
  db: Db,
  actor: ValidationActor,
  jobId: string,
): Promise<unknown> {
  return withTenant(db.pool, actor.workspaceId, async (tx) => {
    const result = await tx.query<{ status: unknown }>(
      "SELECT public.portability_job_status($1::uuid, $2::uuid, $3::text) AS status",
      [jobId, actor.membershipId, actor.userId],
    );
    return result.rows[0]?.status;
  });
}

function queryText(config: unknown): string {
  if (typeof config === "string") return config;
  if (typeof config === "object" && config !== null && "text" in config) {
    const text = (config as { text: unknown }).text;
    if (typeof text === "string") return text;
  }
  return "";
}

function isPromise(value: unknown): value is Promise<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof (value as { then: unknown }).then === "function"
  );
}

function allowedStop(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error))
    return false;
  const code = (error as { code: unknown }).code;
  return (
    code === "PORTABILITY_STOP_PENDING" || code === "PORTABILITY_UNAVAILABLE"
  );
}

function assertSafe(
  value: unknown,
  upload: PreparedUpload,
  actor: ValidationActor,
): void {
  const text = JSON.stringify(value);
  expect(text.includes(upload.objectKey)).toBe(false);
  expect(text.includes(actor.email)).toBe(false);
  expect(text.includes(actor.userId)).toBe(false);
  expect(text.includes("SECRET_PAYLOAD_TOKEN")).toBe(false);
  expect(text.includes("preparation")).toBe(false);
  expect(text.includes(upload.manifest.source.workspace_id)).toBe(false);
  expect(text.includes(upload.manifest.source.origin_id)).toBe(false);
  expect(text.includes(upload.manifest.source.ledger_id)).toBe(false);
}

test("requestValidation replays one key and tick completes a measured valid archive", async () => {
  const directories: string[] = [];
  await withImportValidation(async (db, _services) => {
    const actor = await loadActor(db);
    const before = await workspaceIdle(db, actor.workspaceId);
    const upload = await uploadFixtureArchive(db, actor, _services, true);
    const service = await openService(db, upload, directories);
    try {
      const key = randomUUID();
      const input = { archiveRef: upload.ref.id, sha256: upload.ref.sha256 };
      const first = await service.requestValidation(actorOf(actor), input, key);
      const second = await service.requestValidation(
        actorOf(actor),
        input,
        key,
      );
      expect(second.id).toBe(first.id);
      expect(first.kind).toBe("validate");
      await service.tick();
      const view = await service.job(actorOf(actor), first.id);
      expect(view.kind).toBe("validate");
      expect(view.state).toBe("completed");
      const validation = validationOf(view);
      expect(validation.valid).toBe(true);
      expect(validation.counts?.workspace).toBe(1);
      const stored = await db.root.query<{
        state: string;
        validation_result: {
          archive_hash?: string;
          counts?: { workspace?: number };
          preparation?: unknown;
        };
      }>(
        `SELECT state, validation_result
           FROM public.portability_jobs
          WHERE id = $1::uuid AND workspace_id = $2::uuid AND kind = 'validate'`,
        [first.id, actor.workspaceId],
      );
      expect(stored.rows[0]?.state).toBe("completed");
      expect(stored.rows[0]?.validation_result.archive_hash).toBe(
        upload.ref.sha256,
      );
      expect(stored.rows[0]?.validation_result.counts?.workspace).toBe(1);
      expect(stored.rows[0]?.validation_result.preparation).toBeUndefined();
      const status = await publicStatus(db, actor, first.id);
      assertSafe(status, upload, actor);
      assertSafe(view, upload, actor);
      expect(await workspaceIdle(db, actor.workspaceId)).toEqual(before);
    } finally {
      await service.stop();
    }
  }).finally(async () => {
    await Promise.all(
      directories.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });
});

test("an invalid semantic archive completes validation without activating import", async () => {
  const directories: string[] = [];
  await withImportValidation(async (db, services) => {
    const actor = await loadActor(db);
    const upload = await uploadFixtureArchive(db, actor, services, false);
    const service = await openService(db, upload, directories);
    try {
      const created = await service.requestValidation(
        actorOf(actor),
        { archiveRef: upload.ref.id, sha256: upload.ref.sha256 },
        randomUUID(),
      );
      await service.tick();
      const view = await service.job(actorOf(actor), created.id);
      expect(view.kind).toBe("validate");
      expect(view.state).toBe("completed");
      const validation = validationOf(view);
      expect(validation.valid).toBe(false);
      expect((validation.errors ?? []).length).toBeGreaterThan(0);
      for (const issue of validation.errors ?? [])
        expect(issue.code).toMatch(/^[a-z0-9_]+$/);
      const status = await publicStatus(db, actor, created.id);
      assertSafe(status, upload, actor);
      assertSafe(validation, upload, actor);
      const idle = await workspaceIdle(db, actor.workspaceId);
      expect(idle.lifecycle).toBe("active");
      expect(idle.imports).toBe(0);
      expect(idle.sites).toBe(0);
      expect(idle.maps).toBe(0);
    } finally {
      await service.stop();
    }
  }).finally(async () => {
    await Promise.all(
      directories.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });
});

test("a corrupted spool archive fails closed and leaves the upload hold", async () => {
  const directories: string[] = [];
  await withImportValidation(async (db, services) => {
    const actor = await loadActor(db);
    const upload = await uploadFixtureArchive(db, actor, services, true);
    const hold = await uploadHold(db, actor.workspaceId, upload);
    const spool = new PortabilitySpoolStorage({ root: upload.spoolRoot });
    const path = await spool.pathForRead(upload.objectKey);
    await writeFile(path, Buffer.from("not-a-zip"));
    const service = await openService(db, upload, directories);
    try {
      const created = await service.requestValidation(
        actorOf(actor),
        { archiveRef: upload.ref.id, sha256: upload.ref.sha256 },
        randomUUID(),
      );
      await service.tick();
      await service.tick();
      const view = await service.job(actorOf(actor), created.id);
      expect(view.state).toBe("failed");
      const stored = await db.root.query<{
        state: string;
        phase: string;
        safe_error: string | null;
      }>(
        "SELECT state, phase, safe_error FROM public.portability_jobs WHERE id = $1::uuid",
        [created.id],
      );
      expect(stored.rows[0]).toMatchObject({
        state: "failed",
        safe_error: "IMPORT_ARCHIVE_INVALID",
      });
      expect(stored.rows[0]?.state).not.toBe("completed");
      expect(JSON.stringify(stored.rows[0]).includes("not-a-zip")).toBe(false);
      const after = await uploadHold(db, actor.workspaceId, upload);
      expect(after).toEqual(hold);
      expect(after?.object_state).toBe("ready");
      const file = await stat(path);
      expect(file.isFile()).toBe(true);
      expect(file.size).toBeGreaterThan(0);
      expect((await workspaceIdle(db, actor.workspaceId)).imports).toBe(0);
    } finally {
      await service.stop();
    }
  }).finally(async () => {
    await Promise.all(
      directories.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });
});

test("cancel before tick leaves the source upload ready and does not complete validation", async () => {
  const directories: string[] = [];
  await withImportValidation(async (db, services) => {
    const actor = await loadActor(db);
    const upload = await uploadFixtureArchive(db, actor, services, true);
    const hold = await uploadHold(db, actor.workspaceId, upload);
    const spool = new PortabilitySpoolStorage({ root: upload.spoolRoot });
    const path = await spool.pathForRead(upload.objectKey);
    const before = await stat(path);
    const service = await openService(db, upload, directories);
    try {
      const created = await service.requestValidation(
        actorOf(actor),
        { archiveRef: upload.ref.id, sha256: upload.ref.sha256 },
        randomUUID(),
      );
      const cancelled = await service.cancel(actorOf(actor), created.id);
      expect(cancelled.state).toBe("cancelled");
      const row = await db.root.query<{ state: string; phase: string }>(
        "SELECT state, phase FROM public.portability_jobs WHERE id = $1::uuid AND kind = 'validate'",
        [created.id],
      );
      expect(row.rows[0]).toEqual({ state: "cancelled", phase: "done" });
      await service.tick();
      const afterTick = await db.root.query<{ state: string; phase: string }>(
        "SELECT state, phase FROM public.portability_jobs WHERE id = $1::uuid",
        [created.id],
      );
      expect(afterTick.rows[0]).toEqual({ state: "cancelled", phase: "done" });
      const after = await uploadHold(db, actor.workspaceId, upload);
      expect(after).toEqual(hold);
      expect(after?.object_state).toBe("ready");
      const file = await stat(path);
      expect(file.size).toBe(before.size);
      expect((await workspaceIdle(db, actor.workspaceId)).lifecycle).toBe(
        "active",
      );
    } finally {
      await service.stop();
    }
  }).finally(async () => {
    await Promise.all(
      directories.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });
});

test("stop after complete SQL and before commit rolls the validation back", async () => {
  const directories: string[] = [];
  await withImportValidation(async (db, services) => {
    const actor = await loadActor(db);
    const upload = await uploadFixtureArchive(db, actor, services, true);
    const hold = await uploadHold(db, actor.workspaceId, upload);
    const service = await openService(db, upload, directories);
    const jobs = db.jobs;
    const originalConnect = jobs.connect.bind(jobs);
    const restoreClients: Array<() => void> = [];
    let stopPromise: Promise<unknown> = Promise.resolve();
    let sawComplete = false;
    let stopArmed = false;
    const arm = (client: PoolClient) => {
      const originalQuery = client.query.bind(client);
      const originalRelease = client.release.bind(client);
      client.query = ((...args: unknown[]) => {
        const last = args[args.length - 1];
        if (typeof last === "function") {
          return originalQuery(...(args as Parameters<PoolClient["query"]>));
        }
        const pending = originalQuery(
          ...(args as Parameters<PoolClient["query"]>),
        );
        if (
          !isPromise(pending) ||
          !queryText(args[0]).includes("portability_complete_validation")
        )
          return pending;
        return pending.then((value) => {
          sawComplete = true;
          if (!stopArmed) {
            stopArmed = true;
            const pendingStop = service.stop();
            stopPromise = pendingStop;
            void pendingStop.catch(() => undefined);
          }
          return value;
        });
      }) as PoolClient["query"];
      client.release = ((err?: Error | boolean) => {
        client.query = originalQuery;
        return originalRelease(err);
      }) as PoolClient["release"];
      restoreClients.push(() => {
        client.query = originalQuery;
        client.release = originalRelease;
      });
    };
    jobs.connect = ((...args: unknown[]) => {
      const first = args[0];
      if (typeof first === "function") {
        return originalConnect(first as Parameters<typeof originalConnect>[0]);
      }
      return originalConnect().then((client) => {
        arm(client);
        return client;
      });
    }) as typeof jobs.connect;
    try {
      const created = await service.requestValidation(
        actorOf(actor),
        { archiveRef: upload.ref.id, sha256: upload.ref.sha256 },
        randomUUID(),
      );
      await service.tick().catch((error: unknown) => {
        if (!allowedStop(error)) throw error;
      });
      await stopPromise.catch((error: unknown) => {
        if (!allowedStop(error)) throw error;
      });
      expect(sawComplete).toBe(true);
      const stored = await db.root.query<{
        state: string;
        validation_result: unknown;
      }>(
        `SELECT state, validation_result
           FROM public.portability_jobs
          WHERE id = $1::uuid AND workspace_id = $2::uuid AND kind = 'validate'`,
        [created.id, actor.workspaceId],
      );
      expect(stored.rows).toHaveLength(1);
      expect(stored.rows[0]?.state).not.toBe("completed");
      expect(stored.rows[0]?.validation_result).toBeNull();
      const after = await uploadHold(db, actor.workspaceId, upload);
      expect(after).toEqual(hold);
      expect(after?.object_state).toBe("ready");
    } finally {
      for (const restore of restoreClients) restore();
      jobs.connect = originalConnect;
      await stopPromise.catch(() => undefined);
      await service.stop().catch(() => undefined);
    }
  }).finally(async () => {
    await Promise.all(
      directories.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });
});
