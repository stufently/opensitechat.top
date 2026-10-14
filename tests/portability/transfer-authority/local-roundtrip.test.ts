import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { expect, test } from "vitest";
import { withPublishedTransfer } from "../helpers/project-transfer-fixture.js";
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
  quota,
  importDimensions,
  requestValidation,
  claimJob,
  completeValidation,
} from "../import-core/fixture.js";
import { sqlValidationResult } from "../helpers/import-validation-fixture.js";
import { openArchive } from "../../../packages/adapters/src/portability/zip.js";
import { validateArchive } from "../../../packages/domain/src/portability/import-validation.js";
import { ProjectTransferGateService } from "../../../packages/adapters/src/portability/transfer/gate-service.js";
import { ProjectTransferCleanup } from "../../../packages/adapters/src/portability/transfer/cleanup.js";
import { PrivacyQueueCleaner } from "../../../packages/adapters/src/privacy/queue.js";
import { ProjectTransferFinalizer } from "../../../packages/adapters/src/portability/transfer/finalizer.js";
import { ENTITY_NAMES } from "../../../packages/domain/src/portability/protocol/archive-types.js";
import { returnProjectToSaaS } from "../helpers/return-project-to-saas.js";

test.each([
  "fresh",
  "stale-replay",
  "stale-mfa",
  "rotated-factor",
  "fresh-saas-out",
  "fresh-saas-in",
])(
  "production project authority actual 22-family finalization: %s",
  async (scenario) => {
    const transferFixture = (
      run: Parameters<typeof withPublishedTransfer>[0],
    ) =>
      withPublishedTransfer(run, {
        sourceMode: scenario === "fresh-saas-out" ? "saas" : "selfhosted",
        targetMode: scenario === "fresh-saas-in" ? "saas" : "selfhosted",
        preserveOwner: scenario.startsWith("fresh-saas"),
      });
    await transferFixture(async (f) => {
      const expectedSource =
        scenario === "fresh-saas-out" ? "saas" : "selfhosted";
      const expectedTarget =
        scenario === "fresh-saas-in" ? "saas" : "selfhosted";
      expect(
        (
          await f.db.root.query("SELECT mode FROM workspaces WHERE id=$1", [
            f.actor.workspaceId,
          ])
        ).rows[0].mode,
      ).toBe(expectedSource);
      expect(
        (
          await f.db.root.query("SELECT mode FROM workspaces WHERE id=$1", [
            f.target.workspaceId,
          ])
        ).rows[0].mode,
      ).toBe(expectedTarget);
      const targetOrigin = randomUUID(),
        paths = {
          directory: `${f.directory}/target-journal`,
          backupDirectory: `${f.directory}/target-mirror`,
          originId: targetOrigin,
        };
      await mkdir(paths.directory, { mode: 0o700 });
      await mkdir(paths.backupDirectory, { mode: 0o700 });
      await enrollLocalTombstoneStore({
        ...paths,
        retainedFrom: f.enrollment.requiredFrom,
      });
      const journal = new LocalTombstoneStore(paths),
        privacy = new PrivacyService(f.db.pool, f.storage, journal, {
          hashingKey: f.db.config.hashingKey,
        });
      const upload = new UploadService(
        f.storage,
        new PortabilityUploadStore(f.db.pool, f.db.jobs, quota, {
          hashingKey: f.db.config.hashingKey,
        }),
        { originId: targetOrigin, maximumBytes: 67108864n },
      );
      const authority = new LocalProjectMigrationAuthority(
        f.db.jobs,
        f.journal,
        f.gateLedger,
        f.enrollment,
      );
      const runner = new PortabilityImportRunner(
        f.db.pool,
        f.db.jobs,
        f.storage,
        quota,
        {
          hashingKey: f.db.config.hashingKey,
          originId: targetOrigin,
          journal,
          privacy,
          authority,
        },
      );
      try {
        const uploaded = await upload.accept(
          { body: await f.storage.open(f.download.objectKey) },
          f.target,
        );
        expect(uploaded.id).not.toBe(f.objectId);
        expect(uploaded.sha256).toBe(f.hash);
        const key = (
          await f.db.root.query(
            "SELECT object_key FROM portability_objects WHERE object_id=$1",
            [uploaded.id],
          )
        ).rows[0].object_key;
        const reader = await openArchive({
          path: await f.storage.spool.pathForRead(key),
          expectedArchiveHash: f.hash,
        });
        const manifest = reader.manifest;
        const validated = await validateArchive(reader, {
          archiveHash: f.hash,
          maxRows: 1000,
          targetOwnerEmail: f.target.email,
        });
        expect(validated.valid, JSON.stringify(validated.errors)).toBe(true);
        expect(ENTITY_NAMES.every((e) => validated.counts[e] > 0)).toBe(true);
        const rh = uploadRequesterHash(f.db.config.hashingKey, f.target.userId);
        const validation = await requestValidation(
          f.db,
          f.target,
          uploaded.id,
          f.hash,
          randomUUID(),
          rh,
        );
        const vc = await claimJob(f.db);
        expect(vc.id).toBe(validation);
        const measured = sqlValidationResult(validated);
        await completeValidation(
          f.db,
          f.target.workspaceId,
          validation,
          vc.fence,
          manifest,
          measured,
        );
        const id = await withTenant(
          f.db.pool,
          f.target.workspaceId,
          async (tx) => {
            const id = (
              await tx.query(
                "SELECT portability_prepare_import($1,$2,$3,$4,$5) AS id",
                [
                  validation,
                  randomUUID(),
                  f.target.membershipId,
                  f.target.userId,
                  rh,
                ],
              )
            ).rows[0].id;
            const reservation = await quota.reserve(tx, {
              jobId: id,
              archiveHash: f.hash,
              ...importDimensions(measured),
            });
            await quota.bindArchive(tx, {
              jobId: id,
              reservationId: reservation.id,
              archiveHash: f.hash,
            });
            return id;
          },
        );
        const claimed = await claimJob(f.db);
        expect(claimed.id).toBe(id);
        await runner.execute({
          workspaceId: f.target.workspaceId,
          jobId: id,
          fence: claimed.fence,
        });
        const job = (
          await f.db.root.query(
            "SELECT state,import_authority,import_activation_receipt,protocol_quota FROM portability_jobs WHERE id=$1",
            [id],
          )
        ).rows[0];
        expect(job.state).toBe("completed");
        expect(job.import_authority).toMatchObject({
          sourceGateId: f.gateId,
          sourceArtifactId: f.artifactId,
          targetWorkspaceId: f.target.workspaceId,
        });
        expect(job.protocol_quota.state).toBe("committed");
        for (const table of [
          "sites",
          "visitors",
          "conversations",
          "messages",
          "attachments",
          "attachment_objects",
          "storage_reservations",
          "knowledge_sources",
          "knowledge_chunks",
          "portable_actors",
          "invitations",
        ]) {
          const rows = await f.db.root.query(
            `SELECT count(*)::int n FROM ${table} WHERE workspace_id=$1`,
            [f.target.workspaceId],
          );
          expect(rows.rows[0].n, table).toBeGreaterThan(0);
        }
        expect(
          (
            await f.db.auth.query(
              "SELECT role,state FROM auth_workspace_memberships WHERE id=$1",
              [f.target.membershipId],
            )
          ).rows[0],
        ).toMatchObject({ role: "owner", state: "active" });
        const receipt = await withTenant(
          f.db.jobs,
          f.target.workspaceId,
          (tx) =>
            tx.query(
              "SELECT transfer_target_receipt($1,$2,$3,$4,$5,$6) AS receipt",
              [
                id,
                f.gateId,
                f.artifactId,
                f.objectId,
                f.hash,
                f.actor.workspaceId,
              ],
            ),
        );
        expect(receipt.rows[0]!.receipt.authority.sourceGateId).toBe(f.gateId);
        await expect(
          withTenant(f.db.jobs, f.target.workspaceId, (tx) =>
            tx.query("SELECT transfer_target_receipt($1,$2,$3,$4,$5,$6)", [
              id,
              f.gateId,
              f.artifactId,
              f.objectId,
              "0".repeat(64),
              f.actor.workspaceId,
            ]),
          ),
        ).rejects.toMatchObject({ code: "42501" });
        const sessionId = randomUUID(),
          factorId = randomUUID();
        await f.db.auth.query(
          'UPDATE "user" SET "twoFactorEnabled"=true WHERE id=$1',
          [f.actor.userId],
        );
        await f.db.auth.query(
          'INSERT INTO "twoFactor"(id,secret,"backupCodes","userId",verified)VALUES($1,$2,$3,$4,true)',
          [factorId, "fixture-factor-secret", "[]", f.actor.userId],
        );
        await f.db.auth.query(
          `INSERT INTO session(id,"expiresAt",token,"userId")VALUES($1,now()+interval '1 hour',$2,$3)`,
          [sessionId, randomUUID(), f.actor.userId],
        );
        await f.db.auth.query(
          "INSERT INTO auth_factor_session_proofs(session_id,user_id,factor_id,factor_fingerprint)VALUES($1,$2,$3,encode(digest($4::text,'sha256'),'hex'))",
          [sessionId, f.actor.userId, factorId, "fixture-factor-secret"],
        );
        const finalizer = new ProjectTransferFinalizer(
          f.db.jobs,
          f.db.auth,
          f.gates,
          authority,
          { sourceJournal: f.journal, targetJobs: f.db.jobs },
        );
        const input = {
          workspaceId: f.actor.workspaceId,
          gateId: f.gateId,
          artifactId: f.artifactId,
          archiveObjectId: f.objectId,
          archiveHash: f.hash,
          targetWorkspaceId: f.target.workspaceId,
          targetImportJobId: id,
        };
        if (scenario === "stale-replay")
          await f.journal.appendAndSync({
            version: 1,
            id: randomUUID(),
            origin_id: f.enrollment.originId,
            workspace_id: f.actor.workspaceId,
            requested_at: new Date().toISOString(),
            subject: { kind: "visitor", visitor_id: randomUUID() },
            command_key_id: randomUUID(),
            deleted_command_hashes: [],
          });
        if (scenario === "stale-mfa")
          await f.db.auth.query(
            "UPDATE auth_factor_session_proofs SET verified_at=now()-interval '6 minutes' WHERE session_id=$1",
            [sessionId],
          );
        if (scenario === "rotated-factor")
          await f.db.auth.query(
            'UPDATE "twoFactor" SET secret=$2 WHERE id=$1',
            [factorId, "rotated-fixture-secret"],
          );
        if (!scenario.startsWith("fresh")) {
          await expect(
            finalizer.finalizeLocal(
              { userId: f.actor.userId, sessionId },
              input,
            ),
          ).rejects.toMatchObject({
            code:
              scenario === "stale-replay"
                ? "REPLAY_REQUIRED"
                : "FRESH_MFA_REQUIRED",
          });
          expect(
            (
              await f.db.root.query(
                "SELECT lifecycle FROM workspaces WHERE id=$1",
                [f.actor.workspaceId],
              )
            ).rows[0].lifecycle,
          ).toBe("active");
          expect(
            (
              await f.db.root.query(
                "SELECT state FROM portability_transfer_gates WHERE id=$1",
                [f.gateId],
              )
            ).rows[0].state,
          ).toBe("ready");
          expect(
            (
              await f.db.root.query(
                "SELECT count(*)::int n FROM messages WHERE workspace_id=$1",
                [f.actor.workspaceId],
              )
            ).rows[0].n,
          ).toBeGreaterThan(0);
          return;
        }
        const otherJournalW = (await f.db.member()).actor;
        await f.journal.appendAndSync({
          version: 1,
          id: randomUUID(),
          origin_id: f.enrollment.originId,
          workspace_id: otherJournalW.workspaceId,
          requested_at: new Date().toISOString(),
          subject: { kind: "visitor", visitor_id: randomUUID() },
          command_key_id: randomUUID(),
          deleted_command_hashes: [],
        });
        await finalizer.finalizeLocal(
          { userId: f.actor.userId, sessionId },
          input,
        );
        expect(
          (
            await f.db.root.query(
              "SELECT lifecycle FROM workspaces WHERE id=$1",
              [f.actor.workspaceId],
            )
          ).rows[0].lifecycle,
        ).toBe("transferred");
        expect(
          (
            await f.db.root.query(
              "SELECT count(*)::int n FROM messages WHERE workspace_id=$1",
              [f.actor.workspaceId],
            )
          ).rows[0].n,
        ).toBeGreaterThan(0);
        await expect(
          f.transfer.requestExport(f.actor, {}, randomUUID()),
        ).rejects.toMatchObject({ code: "PORTABILITY_DENIED" });
        const metadata = await withTenant(
          f.db.pool,
          f.actor.workspaceId,
          (tx) =>
            tx.query("SELECT transfer_owner_metadata($1,$2,$3) AS value", [
              f.gateId,
              f.actor.membershipId,
              f.actor.userId,
            ]),
        );
        expect(metadata.rows[0]!.value.state).toBe("finalized");
        // Simulate restoring database rows from before finalization; independent ledgers stay ahead.
        await f.db.root.query(
          "DELETE FROM portability_transfer_gates WHERE id=$1",
          [f.gateId],
        );
        await f.db.root.query(
          "UPDATE workspaces SET lifecycle='active' WHERE id=$1",
          [f.actor.workspaceId],
        );
        const replayWithoutSource = new ProjectTransferGateService(
          f.db.pool,
          f.db.jobs,
          f.gateLedger,
          {
            originId: f.gates.options.originId,
            ledgerId: f.gates.options.ledgerId,
            requiredFrom: f.gates.options.requiredFrom,
          },
        );
        await expect(replayWithoutSource.replay()).rejects.toThrow(
          "TRANSFER_HISTORY_UNAVAILABLE",
        );
        await expect(
          withTenant(f.db.pool, f.actor.workspaceId, (tx) =>
            tx.query(
              "INSERT INTO sites(workspace_id,name)VALUES($1,'cannot reopen')",
              [f.actor.workspaceId],
            ),
          ),
        ).rejects.toMatchObject({ code: "55000" });
        await f.gates.replay();
        expect(
          (
            await f.db.root.query(
              "SELECT lifecycle FROM workspaces WHERE id=$1",
              [f.actor.workspaceId],
            )
          ).rows[0].lifecycle,
        ).toBe("transferred");
        expect(
          (
            await f.db.root.query(
              "SELECT count(*)::int n FROM messages WHERE workspace_id=$1",
              [f.actor.workspaceId],
            )
          ).rows[0].n,
        ).toBeGreaterThan(0);

        const other = (await f.db.member()).actor;
        await withTenant(f.db.pool, other.workspaceId, (tx) =>
          tx.query(
            "INSERT INTO sites(workspace_id,name)VALUES($1,'still live')",
            [other.workspaceId],
          ),
        );
        const cleaner = new PrivacyQueueCleaner(f.db.config.jobUrl);
        const sourcePrivacy = new PrivacyService(
          f.db.pool,
          f.storage,
          f.journal,
          { hashingKey: f.db.config.hashingKey, queue: cleaner },
        );
        try {
          await cleaner.start();
          const cleanup = new ProjectTransferCleanup(
            f.db.pool,
            f.db.auth,
            sourcePrivacy,
          );
          await expect(
            cleanup.erase(
              { userId: other.userId, sessionId },
              { workspaceId: f.actor.workspaceId, gateId: f.gateId },
            ),
          ).rejects.toMatchObject({ code: "FRESH_MFA_REQUIRED" });
          const deletion = await cleanup.erase(
            { userId: f.actor.userId, sessionId },
            { workspaceId: f.actor.workspaceId, gateId: f.gateId },
          );
          for (let n = 0; n < 8; n++) await sourcePrivacy.tick(f.db.jobs);
          expect(
            await sourcePrivacy.jobForAccount(
              { userId: f.actor.userId },
              deletion.id,
            ),
          ).toMatchObject({ state: "completed" });
          for (const table of [
            "portability_transfer_gates",
            "portability_export_provenance",
            "messages",
            "attachments",
          ]) {
            expect(
              (
                await f.db.root.query(
                  `SELECT count(*)::int n FROM ${table} WHERE workspace_id=$1`,
                  [f.actor.workspaceId],
                )
              ).rows[0].n,
              table,
            ).toBe(0);
          }
          await expect(
            authority.acquire({
              targetWorkspaceId: f.target.workspaceId,
              archiveHash: f.hash,
              archiveObjectId: f.objectId,
            }),
          ).rejects.toThrow();
          expect(
            (
              await f.db.root.query(
                "SELECT count(*)::int n FROM messages WHERE workspace_id=$1",
                [f.target.workspaceId],
              )
            ).rows[0].n,
          ).toBeGreaterThan(0);
        } finally {
          await sourcePrivacy.stop();
          await cleaner.stop();
        }
        if (scenario === "fresh-saas-out") {
          await returnProjectToSaaS({
            fixture: f,
            source: f.target,
            sourceJournal: journal,
            sourceOrigin: targetOrigin,
            sessionId,
          });
        }
      } finally {
        await runner.stop();
        await upload.stop();
        await privacy.stop();
      }
    });
  },
  120000,
);
