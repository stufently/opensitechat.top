import { loadActor } from "./import-validation-fixture.js";
import { ProjectTransferGateService } from "../../../packages/adapters/src/portability/transfer/gate-service.js";
import {
  LocalTransferGateLedger,
  enrollLocalTransferGateLedger,
} from "../../../packages/adapters/src/portability/transfer/gate-ledger.js";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { LocalStorage } from "../../../packages/adapters/src/storage/local.js";
import { createPortabilityQuota } from "../../../packages/adapters/src/portability/workspace-quota.js";
import {
  CompositeStoragePort,
  PortabilitySpoolStorage,
} from "../../../packages/adapters/src/storage/portability-spool.js";
import {
  PortabilityService,
  type PortabilityActor,
} from "../../../packages/adapters/src/portability/portability-service.js";
import { openArchive } from "../../../packages/adapters/src/portability/zip.js";
import {
  useFixture as withFixture,
  type Disposable,
} from "./export-publication-fixture.js";
import { scopedRootQuery } from "./export-provenance-fixture.js";
import type { FullCatalog } from "./export-full-catalog-fixture.js";
import {
  enrollLocalTombstoneStore,
  LocalTombstoneStore,
} from "../../../packages/adapters/src/privacy/tombstones.js";
import type { TombstonePort } from "../../../packages/domain/src/ports/tombstones.js";
import { WorkspacesService } from "../../../packages/domain/src/workspaces/service.js";

const ORIGIN = "00000000-0000-4000-8000-000000000001";
const REQUIRED_FROM = "2020-01-01T00:00:00.000Z";
const BLOB = new TextEncoder().encode("blob");
const BLOB_SHA = createHash("sha256").update(BLOB).digest("hex");
const ARCHIVE_MAX = 67n * 1024n * 1024n;

type Actor = PortabilityActor;

async function _expectCode(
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

export async function releaseSeededJob(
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

export async function seedBlob(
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

export async function withService(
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
        createPortabilityQuota(),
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

export async function withPublishedTransfer(
  run: (f: any) => Promise<void>,
  options: {
    sourceMode?: "saas" | "selfhosted";
    targetMode?: "saas" | "selfhosted";
    preserveOwner?: boolean;
  } = {},
) {
  await withService(async (f) => {
    const { db, seeded, actor, storage, directory, journal, ledgerId } = f;
    await db.root.query("UPDATE workspaces SET mode=$2 WHERE id=$1", [
      actor.workspaceId,
      options.sourceMode ?? "selfhosted",
    ]);
    await seedBlob(db, storage, seeded);
    await releaseSeededJob(db, seeded);
    if (options.preserveOwner) {
      if (options.targetMode === "saas")
        await db.root.query(
          'UPDATE "user" SET "emailVerified"=true WHERE id=$1',
          [actor.userId],
        );
      await new WorkspacesService(db.pool).invite(
        { ...actor, kind: "member", role: "owner" },
        { email: `transfer-${randomUUID()}@example.test`, role: "agent" },
      );
    }
    const paths = {
      directory: `${directory}/gates`,
      backupDirectory: `${directory}/gates-mirror`,
      originId: ORIGIN,
    };
    await mkdir(paths.directory, { mode: 0o700 });
    await mkdir(paths.backupDirectory, { mode: 0o700 });
    const gc = await enrollLocalTransferGateLedger({
      ...paths,
      retainedFrom: REQUIRED_FROM,
    });
    const gateLedger = new LocalTransferGateLedger(paths);
    const gates = new ProjectTransferGateService(db.pool, db.jobs, gateLedger, {
      originId: ORIGIN,
      ledgerId: gc.ledger_id,
      requiredFrom: REQUIRED_FROM,
      sourceJournal: {
        port: f.journal,
        ledgerId: f.ledgerId,
        requiredFrom: REQUIRED_FROM,
      },
    });
    let target: Awaited<ReturnType<typeof loadActor>>;
    if (options.preserveOwner) {
      const workspaceId = (
        await db.auth.query("SELECT create_workspace($1,$2,$3) AS id", [
          actor.userId,
          "Transfer target",
          options.targetMode ?? "selfhosted",
        ])
      ).rows[0].id;
      const membership = (
        await db.auth.query(
          "SELECT id,role FROM auth_workspace_memberships WHERE workspace_id=$1 AND user_id=$2",
          [workspaceId, actor.userId],
        )
      ).rows[0];
      const user = (
        await db.auth.query('SELECT email FROM "user" WHERE id=$1', [
          actor.userId,
        ])
      ).rows[0];
      target = {
        workspaceId,
        membershipId: membership.id,
        userId: actor.userId,
        role: membership.role,
        email: user.email,
      };
    } else {
      target = await loadActor(db);
      await db.root.query("UPDATE workspaces SET mode=$2 WHERE id=$1", [
        target.workspaceId,
        options.targetMode ?? "selfhosted",
      ]);
    }
    const gateId = randomUUID(),
      targetWorkspaceId = target.workspaceId;
    await gates.prepare(actor, { gateId, targetWorkspaceId });
    const transfer = new PortabilityService(
      db.pool,
      db.jobs,
      storage,
      createPortabilityQuota(),
      {
        hashingKey: "task14-export-service-hashing-key",
        originId: ORIGIN,
        appVersion: "stage2-export-service-test",
        journal,
        expectedLedgerId: ledgerId,
        requiredFrom: REQUIRED_FROM,
        maximumArchiveBytes: ARCHIVE_MAX,
        transferGates: gates,
      },
    );
    try {
      const created = await transfer.requestTransferExport(
        actor,
        { gateId },
        randomUUID(),
      );
      for (let i = 0; i < 8; i++) await transfer.tick();
      expect(await transfer.job(actor, created.id)).toMatchObject({
        state: "completed",
      });
      const download = await transfer.download(actor, created.id);
      const archive = await openArchive({
        path: await storage.spool.pathForRead(download.objectKey),
        expectedArchiveHash: download.sha256,
      });
      let objectId: string;
      try {
        objectId = archive.manifest.archive_id;
      } finally {
        await archive.close();
      }
      await run({
        ...f,
        transfer,
        gateLedger,
        gates,
        gateId,
        targetWorkspaceId,
        target,
        download,
        artifactId: created.id,
        objectId,
        hash: download.sha256,
        enrollment: {
          sourceWorkspaceId: actor.workspaceId,
          targetWorkspaceId,
          gateId,
          artifactId: created.id,
          originId: ORIGIN,
          ledgerId: f.ledgerId,
          requiredFrom: REQUIRED_FROM,
          gateLedgerId: gc.ledger_id,
          gateRequiredFrom: REQUIRED_FROM,
        },
      });
    } finally {
      await transfer.stop();
    }
  });
}
