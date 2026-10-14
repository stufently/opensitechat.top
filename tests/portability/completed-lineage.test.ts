import { randomUUID } from "node:crypto";
import { PrivacyQueueCleaner } from "../../packages/adapters/src/privacy/queue.js";
import { ProjectTransferFinalizer } from "../../packages/adapters/src/portability/transfer/finalizer.js";
import { expect, test } from "vitest";
import { withEnrolledTransfer } from "./helpers/enrolled-transfer-fixture.js";
import {
  targetJournal,
  uploadArchive,
  validateArchive,
  portability,
} from "./helpers/operator-import-fixture.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";

test.each(["complete", "interrupted"])(
  "completed import replay after verified metadata cleanup: %s",
  async (mode) => {
    await withEnrolledTransfer(async (f) => {
      const enrolled = await f.service.enroll(f.targetOwner, {
        workspaceId: f.target.workspaceId,
        sourceUrl: f.tls.origin,
        credential: f.issued.credential,
      });
      const cleaner = new PrivacyQueueCleaner(f.db.config.jobUrl);
      await cleaner.start();
      const { originId, journal } = await targetJournal(f);
      const privacy = new PrivacyService(f.db.pool, f.storage, journal, {
        hashingKey: f.db.config.hashingKey,
        queue: cleaner,
      });
      const { upload, uploaded } = await uploadArchive(f, originId);
      const service = portability(f, originId, journal, privacy, f.service);
      try {
        const validation = await validateArchive(service, f, uploaded.id);
        const imported = await service.requestImport(
          f.target,
          { validationId: validation.id },
          randomUUID(),
        );
        await service.tick();
        expect((await service.job(f.target, imported.id)).state).toBe(
          "completed",
        );
        const kept = await f.db.root.query(
          "SELECT import_job_id,workspace_id,enrollment_id,authority,activation_receipt FROM portability_import_lineage WHERE import_job_id=$1",
          [imported.id],
        );
        expect(kept.rows[0]).toMatchObject({
          import_job_id: imported.id,
          workspace_id: f.target.workspaceId,
          enrollment_id: enrolled.id,
          authority: {
            sourceArtifactId: f.artifactId,
            archiveHash: f.hash,
            targetWorkspaceId: f.target.workspaceId,
          },
        });
        expect(kept.rows[0].activation_receipt.actualBytes).toBe("4");
        const mapped = await f.db.root.query(
          "SELECT entity,source_hash,target_id,erased FROM portability_import_lineage_maps WHERE import_job_id=$1",
          [imported.id],
        );
        expect(new Set(mapped.rows.map((r: any) => r.entity))).toEqual(
          new Set(["visitors", "conversations"]),
        );
        expect(
          mapped.rows.every((r: any) => /^[a-f0-9]{64}$/.test(r.source_hash)),
        ).toBe(true);
        await expect(
          withTenant(f.db.pool, f.target.workspaceId, (tx) =>
            tx.query("SELECT * FROM portability_import_lineage"),
          ),
        ).rejects.toMatchObject({ code: "42501" });
        const count = await f.db.root.query(
          "SELECT count(*)::int n FROM messages WHERE workspace_id=$1",
          [f.target.workspaceId],
        );
        await withTenant(f.db.jobs, f.target.workspaceId, (tx) =>
          tx.query("SELECT portability_completed_import_gc($1)", [imported.id]),
        );
        expect(
          (
            await f.db.root.query(
              "SELECT id FROM portability_jobs WHERE id=$1",
              [imported.id],
            )
          ).rowCount,
        ).toBe(0);
        expect(
          (
            await f.db.root.query(
              "SELECT count(*)::int n FROM messages WHERE workspace_id=$1",
              [f.target.workspaceId],
            )
          ).rows[0].n,
        ).toBe(count.rows[0].n);
        const receipt = await withTenant(
          f.db.jobs,
          f.target.workspaceId,
          (tx) =>
            tx.query(
              "SELECT transfer_target_receipt($1,$2,$3,$4,$5,$6) AS receipt",
              [
                imported.id,
                f.gateId,
                f.artifactId,
                f.objectId,
                f.hash,
                f.actor.workspaceId,
              ],
            ),
        );
        expect(receipt.rows[0].receipt.authority.archiveHash).toBe(f.hash);
        await service.stop();
        const sourceVisitor = (
          await f.db.root.query(
            "SELECT id FROM visitors WHERE workspace_id=$1 LIMIT 1",
            [f.actor.workspaceId],
          )
        ).rows[0].id;
        const targetVisitor = mapped.rows.find(
          (r: any) => r.entity === "visitors",
        ).target_id;
        const targetFile = (
          await f.db.root.query(
            "SELECT object_key FROM attachment_objects WHERE workspace_id=$1 LIMIT 1",
            [f.target.workspaceId],
          )
        ).rows[0].object_key;
        const deleted = await f.journal.appendAndSync({
          version: 1,
          id: randomUUID(),
          origin_id: f.enrollment.originId,
          workspace_id: f.actor.workspaceId,
          requested_at: new Date().toISOString(),
          subject: { kind: "visitor", visitor_id: sourceVisitor },
          command_key_id: randomUUID(),
          deleted_command_hashes: [],
        });
        const finalizer = new ProjectTransferFinalizer(
          f.db.jobs,
          f.db.auth,
          f.gates,
          await f.service.authorityFor(f.target.workspaceId, enrolled.id),
          { sourceJournal: f.journal, targetJobs: f.db.jobs },
        );
        const finalInput = {
          workspaceId: f.actor.workspaceId,
          gateId: f.gateId,
          artifactId: f.artifactId,
          archiveObjectId: f.objectId,
          archiveHash: f.hash,
          targetWorkspaceId: f.target.workspaceId,
          targetImportJobId: imported.id,
        };
        await expect(
          finalizer.finalizeLocal(f.owner, finalInput),
        ).rejects.toMatchObject({ code: "REPLAY_REQUIRED" });
        let failAppend = mode === "interrupted";
        const failingJournal = new Proxy(journal, {
          get(target, key) {
            if (key === "appendAndSync")
              return async (
                ...args: Parameters<typeof journal.appendAndSync>
              ) => {
                const receipt = await target.appendAndSync(...args);
                if (failAppend) {
                  failAppend = false;
                  throw new Error("test crash after durable append");
                }
                return receipt;
              };
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        let restarted = portability(
          f,
          originId,
          failingJournal,
          privacy,
          f.service,
        );
        try {
          const replayKey = randomUUID();
          const replay = await restarted.requestReplay(
            f.target,
            { importJobId: imported.id },
            replayKey,
          );
          await expect(
            withTenant(f.db.pool, f.target.workspaceId, (tx) =>
              tx.query("SELECT portability_replay_complete($1,1,'{}'::jsonb)", [
                replay.id,
              ]),
            ),
          ).rejects.toMatchObject({ code: "42501" });
          if (mode === "interrupted") {
            await expect(restarted.tick()).rejects.toMatchObject({
              code: "PORTABILITY_UNAVAILABLE",
            });
            expect((await restarted.job(f.target, replay.id)).state).toBe(
              "retrying",
            );
            expect(
              (
                await f.db.root.query(
                  "SELECT id FROM messages WHERE workspace_id=$1",
                  [f.target.workspaceId],
                )
              ).rowCount,
            ).toBeGreaterThan(0);
            await expect(
              withTenant(f.db.jobs, f.target.workspaceId, (tx) =>
                tx.query("SELECT transfer_target_receipt($1,$2,$3,$4,$5,$6)", [
                  imported.id,
                  f.gateId,
                  f.artifactId,
                  f.objectId,
                  f.hash,
                  f.actor.workspaceId,
                ]),
              ),
            ).rejects.toMatchObject({ code: "42501" });
            await restarted.stop();
            restarted = portability(f, originId, journal, privacy, f.service);
            expect(
              (
                await restarted.requestReplay(
                  f.target,
                  { importJobId: imported.id },
                  replayKey,
                )
              ).id,
            ).toBe(replay.id);
            await f.db.root.query(
              "UPDATE portability_jobs SET due_at=now() WHERE id=$1",
              [replay.id],
            );
          }
          await restarted.tick();
          expect((await restarted.job(f.target, replay.id)).state).toBe(
            "completed",
          );
          expect(
            (
              await f.db.root.query(
                "SELECT id FROM visitors WHERE workspace_id=$1 AND id=$2",
                [f.target.workspaceId, targetVisitor],
              )
            ).rowCount,
          ).toBe(0);
          expect(
            (
              await f.db.root.query(
                "SELECT id FROM messages WHERE workspace_id=$1",
                [f.target.workspaceId],
              )
            ).rowCount,
          ).toBe(0);
          await expect(f.storage.open(targetFile)).rejects.toBeDefined();
          expect(
            (
              await f.db.root.query(
                "SELECT object_key FROM attachment_objects WHERE workspace_id=$1",
                [f.target.workspaceId],
              )
            ).rowCount,
          ).toBe(0);
          const advanced = await withTenant(
            f.db.jobs,
            f.target.workspaceId,
            (tx) =>
              tx.query(
                "SELECT transfer_target_receipt($1,$2,$3,$4,$5,$6) AS receipt",
                [
                  imported.id,
                  f.gateId,
                  f.artifactId,
                  f.objectId,
                  f.hash,
                  f.actor.workspaceId,
                ],
              ),
          );
          expect(advanced.rows[0].receipt.authority.through).toEqual({
            cursor: deleted.cursor,
            digest: deleted.digest,
          });
          const erased = await f.db.root.query(
            "SELECT target_id,parent_visitor_id,erased FROM portability_import_lineage_maps WHERE import_job_id=$1",
            [imported.id],
          );
          expect(
            erased.rows.every(
              (r: any) =>
                r.erased &&
                r.target_id === null &&
                r.parent_visitor_id === null,
            ),
          ).toBe(true);
          await finalizer.finalizeLocal(f.owner, finalInput);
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
                "SELECT id FROM messages WHERE workspace_id=$1",
                [f.actor.workspaceId],
              )
            ).rowCount,
          ).toBeGreaterThan(0);
        } finally {
          await restarted.stop();
        }
      } finally {
        await service.stop();
        await upload.stop();
        await privacy.stop();
        await cleaner.stop();
      }
    });
  },
  120000,
);
