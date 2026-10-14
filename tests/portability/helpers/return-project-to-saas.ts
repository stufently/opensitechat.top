import { randomUUID } from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import { expect } from "vitest";
import { withTenant } from "../../../packages/db/src/tenant-transaction.js";
import { LocalProjectMigrationAuthority } from "../../../packages/adapters/src/portability/transfer/local-authority.js";
import { UploadService } from "../../../packages/domain/src/portability/upload-service.js";
import {
  PortabilityUploadStore,
  uploadRequesterHash,
} from "../../../packages/adapters/src/portability/upload-store.js";
import { PortabilityImportRunner } from "../../../packages/adapters/src/portability/import-runner.js";
import {
  LocalTombstoneStore,
  enrollLocalTombstoneStore,
} from "../../../packages/adapters/src/privacy/tombstones.js";
import { PrivacyService } from "../../../packages/domain/src/privacy/deletion.js";
import {
  importDimensions,
  requestValidation,
  claimJob,
  completeValidation,
} from "../import-core/fixture.js";
import { sqlValidationResult } from "./import-validation-fixture.js";
import { openArchive } from "../../../packages/adapters/src/portability/zip.js";
import { validateArchive } from "../../../packages/domain/src/portability/import-validation.js";
import { ProjectTransferGateService } from "../../../packages/adapters/src/portability/transfer/gate-service.js";
import { ProjectTransferFinalizer } from "../../../packages/adapters/src/portability/transfer/finalizer.js";
import { ENTITY_NAMES } from "../../../packages/domain/src/portability/protocol/archive-types.js";
import {
  LocalTransferGateLedger,
  enrollLocalTransferGateLedger,
} from "../../../packages/adapters/src/portability/transfer/gate-ledger.js";
import { PortabilityService } from "../../../packages/adapters/src/portability/portability-service.js";
import { createPortabilityQuota } from "../../../packages/adapters/src/portability/workspace-quota.js";
import type { TombstonePort } from "../../../packages/domain/src/ports/tombstones.js";

const ARCHIVE_MAX = 67n * 1024n * 1024n;

type Owner = {
  workspaceId: string;
  membershipId: string;
  userId: string;
  role: string;
  email: string;
};

type SourceJournal = TombstonePort & {
  coverage(): Promise<{ ledger_id: string; retained_from: string }>;
};

type MonthCount = { month: string; n: number };

async function monthCounts(f: any, workspaceId: string): Promise<MonthCount[]> {
  const found = await f.db.root.query(
    `SELECT to_char(created_at AT TIME ZONE 'UTC','YYYY-MM') AS month,
            count(*)::int AS n
       FROM conversations
      WHERE workspace_id=$1
      GROUP BY month
      ORDER BY month`,
    [workspaceId],
  );
  return found.rows;
}

export async function returnProjectToSaaS({
  fixture: f,
  source,
  sourceJournal,
  sourceOrigin,
  sessionId,
}: {
  fixture: any;
  source: Owner;
  sourceJournal: SourceJournal;
  sourceOrigin: string;
  sessionId: string;
}): Promise<void> {
  expect(
    (
      await f.db.root.query("SELECT mode FROM workspaces WHERE id=$1", [
        source.workspaceId,
      ])
    ).rows[0].mode,
  ).toBe("selfhosted");
  const sourceMonths = await monthCounts(f, source.workspaceId);
  const sourceConversations = (
    await f.db.root.query(
      "SELECT count(*)::int n FROM conversations WHERE workspace_id=$1",
      [source.workspaceId],
    )
  ).rows[0].n as number;
  const sourceMessages = (
    await f.db.root.query(
      "SELECT count(*)::int n FROM messages WHERE workspace_id=$1",
      [source.workspaceId],
    )
  ).rows[0].n as number;
  const sourceFiles = (
    await f.db.root.query(
      "SELECT count(*)::int n FROM attachments WHERE workspace_id=$1",
      [source.workspaceId],
    )
  ).rows[0].n as number;
  expect(sourceConversations).toBeGreaterThan(0);
  expect(sourceMessages).toBeGreaterThan(0);
  expect(sourceFiles).toBeGreaterThan(0);
  expect(sourceMonths.length).toBeGreaterThan(0);

  // This positive SaaS return fixture represents an already verified global account.
  await f.db.root.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [
    source.userId,
  ]);
  const workspaceId = (
    await f.db.auth.query("SELECT create_workspace($1,$2,$3) AS id", [
      source.userId,
      "Return to SaaS",
      "saas",
    ])
  ).rows[0].id as string;
  const membership = (
    await f.db.auth.query(
      "SELECT id,role FROM auth_workspace_memberships WHERE workspace_id=$1 AND user_id=$2",
      [workspaceId, source.userId],
    )
  ).rows[0];
  const target: Owner = {
    workspaceId,
    membershipId: membership.id,
    userId: source.userId,
    role: membership.role,
    email: source.email,
  };

  const coverage = await sourceJournal.coverage();
  const gateDirectory = `${f.directory}/return-gates-${randomUUID()}`;
  const gateMirror = `${f.directory}/return-gates-mirror-${randomUUID()}`;
  await mkdir(gateDirectory, { mode: 0o700 });
  await mkdir(gateMirror, { mode: 0o700 });
  await chmod(gateDirectory, 0o700);
  await chmod(gateMirror, 0o700);
  const gatePaths = {
    directory: gateDirectory,
    backupDirectory: gateMirror,
    originId: sourceOrigin,
  };
  const gateCoverage = await enrollLocalTransferGateLedger({
    ...gatePaths,
    retainedFrom: coverage.retained_from,
  });
  const gateLedger = new LocalTransferGateLedger(gatePaths);
  const gates = new ProjectTransferGateService(
    f.db.pool,
    f.db.jobs,
    gateLedger,
    {
      originId: sourceOrigin,
      ledgerId: gateCoverage.ledger_id,
      requiredFrom: coverage.retained_from,
      sourceJournal: {
        port: sourceJournal,
        ledgerId: coverage.ledger_id,
        requiredFrom: coverage.retained_from,
      },
    },
  );
  const gateId = randomUUID();
  await gates.prepare(source, {
    gateId,
    targetWorkspaceId: target.workspaceId,
  });
  const transfer = new PortabilityService(
    f.db.pool,
    f.db.jobs,
    f.storage,
    createPortabilityQuota(),
    {
      hashingKey: f.db.config.hashingKey,
      originId: sourceOrigin,
      appVersion: "quota-chain",
      journal: sourceJournal,
      expectedLedgerId: coverage.ledger_id,
      requiredFrom: coverage.retained_from,
      maximumArchiveBytes: ARCHIVE_MAX,
      transferGates: gates,
    },
  );

  let privacy: PrivacyService | undefined;
  let upload: UploadService | undefined;
  let runner: PortabilityImportRunner | undefined;
  let exportArchive: Awaited<ReturnType<typeof openArchive>> | undefined;
  let uploadedArchive: Awaited<ReturnType<typeof openArchive>> | undefined;
  try {
    const created = await transfer.requestTransferExport(
      source,
      { gateId },
      randomUUID(),
    );
    let exportState = "";
    for (let i = 0; i < 12 && exportState !== "completed"; i++) {
      await transfer.tick();
      exportState = (await transfer.job(source, created.id)).state;
    }
    expect(exportState).toBe("completed");
    const download = await transfer.download(source, created.id);
    exportArchive = await openArchive({
      path: await f.storage.spool.pathForRead(download.objectKey),
      expectedArchiveHash: download.sha256,
    });
    const manifest = exportArchive.manifest;
    const exported = await validateArchive(exportArchive, {
      archiveHash: download.sha256,
      maxRows: 1000,
      targetOwnerEmail: source.email,
    });
    expect(exported.valid, JSON.stringify(exported.errors)).toBe(true);
    expect(ENTITY_NAMES.every((name) => exported.counts[name] > 0)).toBe(true);
    expect(manifest.archive_id).toBeTruthy();

    const destinationOrigin = randomUUID();
    const journalDirectory = `${f.directory}/return-journal-${randomUUID()}`;
    const journalMirror = `${f.directory}/return-mirror-${randomUUID()}`;
    await mkdir(journalDirectory, { mode: 0o700 });
    await mkdir(journalMirror, { mode: 0o700 });
    await chmod(journalDirectory, 0o700);
    await chmod(journalMirror, 0o700);
    const journalPaths = {
      directory: journalDirectory,
      backupDirectory: journalMirror,
      originId: destinationOrigin,
    };
    await enrollLocalTombstoneStore({
      ...journalPaths,
      retainedFrom: coverage.retained_from,
    });
    const journal = new LocalTombstoneStore(journalPaths);
    privacy = new PrivacyService(f.db.pool, f.storage, journal, {
      hashingKey: f.db.config.hashingKey,
    });
    const quota = createPortabilityQuota();
    const authority = new LocalProjectMigrationAuthority(
      f.db.jobs,
      sourceJournal,
      gateLedger,
      {
        sourceWorkspaceId: source.workspaceId,
        targetWorkspaceId: target.workspaceId,
        gateId,
        artifactId: created.id,
        originId: sourceOrigin,
        ledgerId: coverage.ledger_id,
        requiredFrom: coverage.retained_from,
        gateLedgerId: gateCoverage.ledger_id,
        gateRequiredFrom: coverage.retained_from,
      },
    );
    upload = new UploadService(
      f.storage,
      new PortabilityUploadStore(f.db.pool, f.db.jobs, quota, {
        hashingKey: f.db.config.hashingKey,
      }),
      { originId: destinationOrigin, maximumBytes: ARCHIVE_MAX },
    );
    runner = new PortabilityImportRunner(
      f.db.pool,
      f.db.jobs,
      f.storage,
      quota,
      {
        hashingKey: f.db.config.hashingKey,
        originId: destinationOrigin,
        journal,
        privacy,
        authority,
      },
    );

    const uploaded = await upload.accept(
      { body: await f.storage.open(download.objectKey) },
      target,
    );
    expect(uploaded.id).not.toBe(manifest.archive_id);
    expect(uploaded.sha256).toBe(download.sha256);
    const key = (
      await f.db.root.query(
        "SELECT object_key FROM portability_objects WHERE object_id=$1",
        [uploaded.id],
      )
    ).rows[0].object_key;
    uploadedArchive = await openArchive({
      path: await f.storage.spool.pathForRead(key),
      expectedArchiveHash: download.sha256,
    });
    const uploadedManifest = uploadedArchive.manifest;
    const validated = await validateArchive(uploadedArchive, {
      archiveHash: download.sha256,
      maxRows: 1000,
      targetOwnerEmail: target.email,
    });
    expect(validated.valid, JSON.stringify(validated.errors)).toBe(true);
    expect(ENTITY_NAMES.every((name) => validated.counts[name] > 0)).toBe(true);
    const rh = uploadRequesterHash(f.db.config.hashingKey, target.userId);
    const validation = await requestValidation(
      f.db,
      target,
      uploaded.id,
      download.sha256,
      randomUUID(),
      rh,
    );
    const vc = await claimJob(f.db);
    expect(vc.id).toBe(validation);
    const measured = sqlValidationResult(validated);
    await completeValidation(
      f.db,
      target.workspaceId,
      validation,
      vc.fence,
      uploadedManifest,
      measured,
    );
    const importJobId = await withTenant(
      f.db.pool,
      target.workspaceId,
      async (tx) => {
        const id = (
          await tx.query(
            "SELECT portability_prepare_import($1,$2,$3,$4,$5) AS id",
            [validation, randomUUID(), target.membershipId, target.userId, rh],
          )
        ).rows[0].id as string;
        const reservation = await quota.reserve(tx, {
          jobId: id,
          archiveHash: download.sha256,
          ...importDimensions(measured),
        });
        await quota.bindArchive(tx, {
          jobId: id,
          reservationId: reservation.id,
          archiveHash: download.sha256,
        });
        return id;
      },
    );
    const claimed = await claimJob(f.db);
    expect(claimed.id).toBe(importJobId);
    await runner.execute({
      workspaceId: target.workspaceId,
      jobId: importJobId,
      fence: claimed.fence,
    });
    const job = (
      await f.db.root.query(
        "SELECT state,import_authority,protocol_quota FROM portability_jobs WHERE id=$1",
        [importJobId],
      )
    ).rows[0];
    expect(job.state).toBe("completed");
    expect(job.protocol_quota.state).toBe("committed");
    expect(job.import_authority).toMatchObject({
      sourceGateId: gateId,
      sourceArtifactId: created.id,
      targetWorkspaceId: target.workspaceId,
    });
    expect(
      (
        await f.db.auth.query(
          "SELECT role,state FROM auth_workspace_memberships WHERE id=$1",
          [target.membershipId],
        )
      ).rows[0],
    ).toMatchObject({ role: "owner", state: "active" });

    expect(await monthCounts(f, target.workspaceId)).toEqual(sourceMonths);
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int n FROM conversations WHERE workspace_id=$1",
          [target.workspaceId],
        )
      ).rows[0].n,
    ).toBe(sourceConversations);
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int n FROM messages WHERE workspace_id=$1",
          [target.workspaceId],
        )
      ).rows[0].n,
    ).toBe(sourceMessages);
    const active = await f.db.auth.query(
      `SELECT user_id,role,state
         FROM auth_workspace_memberships
        WHERE workspace_id=$1 AND state='active'`,
      [target.workspaceId],
    );
    expect(active.rows).toHaveLength(1);
    expect(active.rows[0]).toMatchObject({
      user_id: source.userId,
      role: "owner",
      state: "active",
    });
    expect(
      (
        await f.db.root.query(
          `SELECT count(DISTINCT lower(email))::int n
             FROM invitations
            WHERE workspace_id=$1
              AND accepted_at IS NULL
              AND expires_at > now()
              AND lower(email) <> lower($2)`,
          [target.workspaceId, target.email],
        )
      ).rows[0].n,
    ).toBe(1);
    const currentMonth = (
      await f.db.root.query(
        "SELECT to_char(now() AT TIME ZONE 'UTC','YYYY-MM') AS month",
      )
    ).rows[0].month as string;
    const currentDialogs =
      sourceMonths.find((row) => row.month === currentMonth)?.n ?? 0;
    const usage = await withTenant(f.db.pool, target.workspaceId, (tx) =>
      tx.query("SELECT quota_usage_snapshot() AS snapshot"),
    );
    const snapshot = usage.rows[0]!.snapshot;
    expect(snapshot.staff).toBe("2");
    expect(snapshot.monthlyDialogs).toBe(String(currentDialogs));

    const finalizer = new ProjectTransferFinalizer(
      f.db.jobs,
      f.db.auth,
      gates,
      authority,
      { sourceJournal, targetJobs: f.db.jobs },
    );
    await finalizer.finalizeLocal(
      { userId: source.userId, sessionId },
      {
        workspaceId: source.workspaceId,
        gateId,
        artifactId: created.id,
        archiveObjectId: manifest.archive_id,
        archiveHash: download.sha256,
        targetWorkspaceId: target.workspaceId,
        targetImportJobId: importJobId,
      },
    );
    expect(
      (
        await f.db.root.query("SELECT lifecycle FROM workspaces WHERE id=$1", [
          source.workspaceId,
        ])
      ).rows[0].lifecycle,
    ).toBe("transferred");
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int n FROM messages WHERE workspace_id=$1",
          [source.workspaceId],
        )
      ).rows[0].n,
    ).toBe(sourceMessages);
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int n FROM attachments WHERE workspace_id=$1",
          [source.workspaceId],
        )
      ).rows[0].n,
    ).toBe(sourceFiles);
    expect(
      (
        await f.db.root.query(
          "SELECT mode,lifecycle FROM workspaces WHERE id=$1",
          [target.workspaceId],
        )
      ).rows[0],
    ).toMatchObject({ mode: "saas", lifecycle: "active" });
    await expect(
      transfer.requestExport(source, {}, randomUUID()),
    ).rejects.toMatchObject({ code: "PORTABILITY_DENIED" });
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM portability_transfer_gates WHERE id=$1",
          [gateId],
        )
      ).rows[0].state,
    ).toBe("finalized");
    const metadata = await withTenant(f.db.pool, source.workspaceId, (tx) =>
      tx.query("SELECT transfer_owner_metadata($1,$2,$3) AS value", [
        gateId,
        source.membershipId,
        source.userId,
      ]),
    );
    expect(metadata.rows[0]!.value.state).toBe("finalized");
  } finally {
    if (exportArchive) await exportArchive.close();
    if (uploadedArchive) await uploadedArchive.close();
    if (runner) await runner.stop();
    if (upload) await upload.stop();
    if (privacy) await privacy.stop();
    await transfer.stop();
  }
}
