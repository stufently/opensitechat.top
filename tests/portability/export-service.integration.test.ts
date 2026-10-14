import { createHash, randomUUID } from "node:crypto";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { chmod, mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
import { SelfhostProtocolQuota } from "../../packages/adapters/src/portability/selfhost-protocol-quota.js";
import {
  CompositeStoragePort,
  PortabilitySpoolStorage,
} from "../../packages/adapters/src/storage/portability-spool.js";
import {
  PortabilityService,
  type PortabilityActor,
} from "../../packages/adapters/src/portability/portability-service.js";
import { openArchive } from "../../packages/adapters/src/portability/zip.js";
import { ENTITY_NAMES } from "../../packages/domain/src/portability/protocol/archive-types.js";
import {
  useFixture as withFixture,
  type Disposable,
} from "./helpers/export-publication-fixture.js";
import { scopedRootQuery } from "./helpers/export-provenance-fixture.js";
import type { FullCatalog } from "./helpers/export-full-catalog-fixture.js";
import {
  enrollLocalTombstoneStore,
  LocalTombstoneStore,
} from "../../packages/adapters/src/privacy/tombstones.js";
import type { TombstonePort } from "../../packages/domain/src/ports/tombstones.js";

const ORIGIN = "00000000-0000-4000-8000-000000000001";
const REQUIRED_FROM = "2020-01-01T00:00:00.000Z";
const BLOB = new TextEncoder().encode("blob");
const BLOB_SHA = createHash("sha256").update(BLOB).digest("hex");
const ARCHIVE_MAX = 67n * 1024n * 1024n;

type Actor = PortabilityActor;

async function expectCode(
  run: () => Promise<unknown>,
  code: string,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code });
    return;
  }
  throw new Error(`expected ${code}`);
}

async function actorOf(db: Disposable, seeded: FullCatalog): Promise<Actor> {
  const found = await db.root.query<{ membership_id: string; user_id: string }>(
    `SELECT m.id::text AS membership_id, m.user_id::text AS user_id
       FROM public.memberships m
       JOIN public.portability_jobs j ON j.requester_membership_id = m.id AND j.workspace_id = m.workspace_id
      WHERE j.id = $1::uuid AND j.workspace_id = $2::uuid`,
    [seeded.jobId, seeded.workspaceId],
  );
  expect(found.rows).toHaveLength(1);
  return {
    workspaceId: seeded.workspaceId,
    membershipId: found.rows[0]!.membership_id,
    userId: found.rows[0]!.user_id,
  };
}

async function releaseSeededJob(
  db: Disposable,
  seeded: FullCatalog,
): Promise<void> {
  const removed = await scopedRootQuery(
    db.root,
    seeded.workspaceId,
    `DELETE FROM public.portability_jobs WHERE id = $1::uuid AND workspace_id = $2::uuid`,
    [seeded.jobId, seeded.workspaceId],
  );
  expect(removed.rowCount).toBe(1);
}

async function seedBlob(
  db: Disposable,
  storage: CompositeStoragePort,
  seeded: FullCatalog,
): Promise<void> {
  const updated = await scopedRootQuery(
    db.root,
    seeded.workspaceId,
    `UPDATE public.attachments SET sha256 = $3, byte_size = 4
      WHERE workspace_id = $1::uuid AND ready_key = $2`,
    [seeded.workspaceId, seeded.readyKey, BLOB_SHA],
  );
  expect(updated.rowCount).toBe(1);
  await storage.put(seeded.readyKey, BLOB, "text/plain");
}

async function withService(
  run: (ctx: {
    db: Disposable;
    seeded: FullCatalog;
    actor: Actor;
    storage: CompositeStoragePort;
    service: PortabilityService;
    directory: string;
    ledgerId: string;
    journal: TombstonePort;
  }) => Promise<void>,
  journal?: { originId?: string; ledgerId?: string; requiredFrom?: string },
): Promise<void> {
  let directory: string | undefined;
  try {
    await withFixture(async (db, seeded) => {
      directory = await mkdtemp("/var/tmp/task14-helper-export-");
      await chmod(directory, 0o700);
      const primary = join(directory, "primary");
      const spool = join(directory, "spool");
      const journalDir = join(directory, "journal");
      const journalBackup = join(directory, "journal-backup");
      await mkdir(primary, { mode: 0o700 });
      await mkdir(spool, { mode: 0o700 });
      await mkdir(journalDir, { mode: 0o700 });
      await mkdir(journalBackup, { mode: 0o700 });
      const originId = journal?.originId ?? ORIGIN;
      const coverage = await enrollLocalTombstoneStore({
        directory: journalDir,
        backupDirectory: journalBackup,
        originId,
        retainedFrom: REQUIRED_FROM,
      });
      const storage = new CompositeStoragePort({
        primary: new LocalStorage(primary),
        spool: new PortabilitySpoolStorage({ root: spool }),
      });

      const actor = await actorOf(db, seeded);
      const tombstones = new LocalTombstoneStore({
        directory: journalDir,
        backupDirectory: journalBackup,
        originId,
      });
      const service = new PortabilityService(
        db.pool,
        db.jobs,
        storage,
        new SelfhostProtocolQuota(),
        {
          hashingKey: "task14-export-service-hashing-key",
          originId,
          appVersion: "stage2-export-service-test",
          journal: tombstones,
          expectedLedgerId: journal?.ledgerId ?? coverage.ledger_id,
          requiredFrom: journal?.requiredFrom ?? REQUIRED_FROM,
          maximumArchiveBytes: ARCHIVE_MAX,
        },
      );
      try {
        await run({
          db,
          seeded,
          actor,
          storage,
          service,
          directory,
          ledgerId: coverage.ledger_id,
          journal: tombstones,
        });
      } finally {
        await service.stop();
      }
    });
  } finally {
    if (directory !== undefined)
      await rm(directory, { recursive: true, force: true });
  }
}

async function jobCount(db: Disposable, workspaceId: string): Promise<number> {
  const found = await scopedRootQuery<{ n: number }>(
    db.root,
    workspaceId,
    `SELECT count(*)::integer AS n FROM public.portability_jobs WHERE workspace_id = $1::uuid`,
    [workspaceId],
  );
  return found.rows[0]!.n;
}

test("requests one ordinary export, replays the key, and downloads the archive", async () => {
  await withService(async ({ db, seeded, actor, storage, service }) => {
    await seedBlob(db, storage, seeded);
    await releaseSeededJob(db, seeded);
    const key = randomUUID();
    const created = await service.requestExport(
      actor,
      { siteIds: [seeded.siteId] },
      key,
    );
    expect(created).toMatchObject({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      kind: "export",
    });
    const replay = await service.requestExport(
      actor,
      { siteIds: [seeded.siteId] },
      key,
    );
    expect(replay.id).toBe(created.id);
    await expectCode(
      () => service.requestExport(actor, { siteIds: [randomUUID()] }, key),
      "PORTABILITY_CONFLICT",
    );
    for (let attempt = 0; attempt < 8; attempt += 1) await service.tick();
    const view = await service.job(actor, created.id);
    expect(view).toMatchObject({
      id: created.id,
      kind: "export",
      state: "completed",
    });
    expect(view).not.toHaveProperty("objectKey");
    expect(view).not.toHaveProperty("userId");
    expect(JSON.stringify(view)).not.toMatch(/@|ready\/|portability-spool/);
    const proof = await service.download(actor, created.id);
    expect(proof.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(proof.bytes > 0n).toBe(true);
    const reader = await openArchive({
      path: await storage.spool.pathForRead(proof.objectKey),
      expectedArchiveHash: proof.sha256,
    });
    try {
      expect(reader.manifest.entities.map((entity) => entity.name)).toEqual([
        ...ENTITY_NAMES,
      ]);
      expect(reader.manifest.files).toEqual([
        expect.objectContaining({ sha256: BLOB_SHA, bytes: "4" }),
      ]);
    } finally {
      await reader.close();
    }
    expect(await readBytes(await storage.open(seeded.readyKey))).toEqual(BLOB);
  });
}, 120_000);

test("denies an agent and a foreign member, and admits a bounded free SaaS export", async () => {
  await withService(async ({ db, seeded, storage, service }) => {
    await seedBlob(db, storage, seeded);
    const before = await jobCount(db, seeded.workspaceId);
    const agentCall = await db.member("agent");
    await expectCode(
      () =>
        service.requestExport(
          agentCall.actor,
          { siteIds: [seeded.siteId] },
          randomUUID(),
        ),
      "PORTABILITY_DENIED",
    );
    expect(await jobCount(db, agentCall.actor.workspaceId)).toBe(0);
    await expectCode(
      () =>
        service.requestExport(
          {
            workspaceId: seeded.workspaceId,
            membershipId: randomUUID(),
            userId: randomUUID(),
          },
          { siteIds: [seeded.siteId] },
          randomUUID(),
        ),
      "PORTABILITY_DENIED",
    );
    expect(await jobCount(db, seeded.workspaceId)).toBe(before);
    const owner = (await db.member("owner")).actor;
    await db.root.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [
      owner.userId,
    ]);
    const created = await db.auth.query<{ id: string }>(
      "SELECT create_workspace($1, $2, 'saas') AS id",
      [owner.userId, "Export SaaS"],
    );
    const saasId = created.rows[0]!.id;
    const member = await db.auth.query<{ id: string; user_id: string }>(
      `SELECT id, user_id::text AS user_id
         FROM public.auth_workspace_memberships
        WHERE workspace_id = $1::uuid AND user_id = $2 AND state = 'active' AND role = 'owner'`,
      [saasId, owner.userId],
    );
    const saasOwner = {
      kind: "member" as const,
      role: "owner" as const,
      workspaceId: saasId,
      membershipId: member.rows[0]!.id,
      userId: member.rows[0]!.user_id,
    };
    const site = await new WorkspacesService(db.pool).createSite(saasOwner, {
      name: "Free export",
      origin: "https://free-export.example",
    });
    const queued = await service.requestExport(
      saasOwner,
      { siteIds: [site.id] },
      randomUUID(),
    );
    expect(queued).toMatchObject({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      kind: "export",
      state: "queued",
    });
    expect(await jobCount(db, saasId)).toBe(1);
    const cancelled = await service.cancel(saasOwner, queued.id);
    expect(cancelled.id).toBe(queued.id);
    expect(await readBytes(await storage.open(seeded.readyKey))).toEqual(BLOB);
  });
}, 120_000);

test("cancel then ticks remove the spool and release the cap while provenance remains", async () => {
  await withService(async ({ db, seeded, actor, storage, service }) => {
    await seedBlob(db, storage, seeded);
    await releaseSeededJob(db, seeded);
    const created = await service.requestExport(
      actor,
      { siteIds: [seeded.siteId] },
      randomUUID(),
    );
    for (let attempt = 0; attempt < 8; attempt += 1) await service.tick();
    const proof = await service.download(actor, created.id);
    const cancelled = await service.cancel(actor, created.id);
    expect(cancelled.id).toBe(created.id);
    for (let attempt = 0; attempt < 8; attempt += 1) await service.tick();
    const jobs = await scopedRootQuery<{ n: number }>(
      db.root,
      seeded.workspaceId,
      `SELECT count(*)::integer AS n FROM public.portability_jobs WHERE id = $1::uuid`,
      [created.id],
    );
    expect(jobs.rows[0]!.n).toBe(0);
    for (const table of [
      "portability_rows",
      "portability_writers",
      "portability_objects",
      "portability_idmaps",
    ]) {
      const left = await scopedRootQuery<{ n: number }>(
        db.root,
        seeded.workspaceId,
        `SELECT count(*)::integer AS n FROM public.${table} WHERE job_id = $1::uuid`,
        [created.id],
      );
      expect(left.rows[0]!.n).toBe(0);
    }
    const provenance = await scopedRootQuery<{
      n: number;
      hash: string | null;
    }>(
      db.root,
      seeded.workspaceId,
      `SELECT count(*)::integer AS n, max(archive_hash) AS hash
         FROM public.portability_export_provenance
        WHERE artifact_id = $1::uuid AND workspace_id = $2::uuid`,
      [created.id, seeded.workspaceId],
    );
    expect(provenance.rows[0]!).toMatchObject({ n: 1, hash: proof.sha256 });
    const held = await db.root.query<{ held: string }>(
      `SELECT coalesce(sum(temporary_byte_cap), 0)::text AS held
         FROM public.portability_jobs WHERE workspace_id = $1::uuid`,
      [seeded.workspaceId],
    );
    expect(held.rows[0]!.held).toBe("0");
    await expect(storage.spool.pathForRead(proof.objectKey)).rejects.toThrow();
    expect(await readBytes(await storage.open(seeded.readyKey))).toEqual(BLOB);
  });
}, 120_000);

test("a journal ledger mismatch fails closed before capture", async () => {
  await withService(
    async ({ db, seeded, actor, storage, ledgerId, journal }) => {
      await seedBlob(db, storage, seeded);
      await releaseSeededJob(db, seeded);
      const mismatches = [
        {
          expectedLedgerId: randomUUID(),
          originId: ORIGIN,
          requiredFrom: REQUIRED_FROM,
        },
        {
          expectedLedgerId: ledgerId,
          originId: "00000000-0000-4000-8000-000000000099",
          requiredFrom: REQUIRED_FROM,
        },
        {
          expectedLedgerId: ledgerId,
          originId: ORIGIN,
          requiredFrom: "2099-01-01T00:00:00.000Z",
        },
      ];
      for (const mismatch of mismatches) {
        const refused = new PortabilityService(
          db.pool,
          db.jobs,
          storage,
          new SelfhostProtocolQuota(),
          {
            hashingKey: "task14-export-service-hashing-key",
            appVersion: "stage2-export-service-test",
            journal,
            maximumArchiveBytes: ARCHIVE_MAX,
            ...mismatch,
          },
        );
        try {
          await expectCode(
            () =>
              refused.requestExport(
                actor,
                { siteIds: [seeded.siteId] },
                randomUUID(),
              ),
            "PORTABILITY_JOURNAL",
          );
        } finally {
          await refused.stop();
        }
      }
      expect(await jobCount(db, seeded.workspaceId)).toBe(0);
      for (const table of [
        "portability_rows",
        "portability_objects",
        "portability_export_provenance",
      ]) {
        const left = await scopedRootQuery<{ n: number }>(
          db.root,
          seeded.workspaceId,
          `SELECT count(*)::integer AS n FROM public.${table} WHERE workspace_id = $1::uuid`,
          [seeded.workspaceId],
        );
        expect(left.rows[0]!.n).toBe(0);
      }
      expect(await readBytes(await storage.open(seeded.readyKey))).toEqual(
        BLOB,
      );
    },
  );
}, 120_000);

async function readBytes(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      parts.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(
    parts.reduce((sum, part) => sum + part.byteLength, 0),
  );
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

test("stop reports pending while its owned database operation remains unsettled", async () => {
  await withService(async ({ db, service }) => {
    let release = () => {};
    let entered = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const original = db.jobs.query.bind(db.jobs);
    const delayed = ((...args: unknown[]) => {
      entered();
      return held.then(() => Reflect.apply(original, db.jobs, args));
    }) as typeof db.jobs.query;
    const spy = vi.spyOn(db.jobs, "query").mockImplementationOnce(delayed);
    const running = service.tick();
    void running.catch(() => undefined);
    try {
      await started;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const stopped = service.stop().then(
        () => "resolved",
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(15_001);
      expect(await stopped).toMatchObject({ code: "PORTABILITY_STOP_PENDING" });
    } finally {
      vi.useRealTimers();
      release();
      await running.catch(() => undefined);
      spy.mockRestore();
      await service.stop();
    }
  });
});
