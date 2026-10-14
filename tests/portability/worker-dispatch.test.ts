import { createHash, randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { withEnrolledTransfer } from "./helpers/enrolled-transfer-fixture.js";
import {
  targetJournal,
  uploadArchive,
  validateArchive,
  lifecycle,
  portability,
  type ImportService,
  type SeenEnrollment,
} from "./helpers/operator-import-fixture.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";
import { RemoteTransferEnrollmentService } from "../../packages/adapters/src/portability/transfer/enrollment.js";
test("real 22-family import restarts on a fresh worker and keeps the server enrollment", async () => {
  await withEnrolledTransfer(async (f) => {
    const enrolled = await f.service.enroll(f.targetOwner, {
      workspaceId: f.target.workspaceId,
      sourceUrl: f.tls.origin,
      credential: f.issued.credential,
    });
    expect(enrolled.id).toEqual(expect.any(String));
    expect(enrolled.proof).toBeTruthy();
    const sourceBefore = await lifecycle(f, f.actor.workspaceId);
    const { originId, journal } = await targetJournal(f);
    const privacy = new PrivacyService(f.db.pool, f.storage, journal, {
      hashingKey: f.db.config.hashingKey,
    });
    const { upload, uploaded } = await uploadArchive(f, originId);
    const first = portability(f, originId, journal, privacy, f.service);
    let restarted: ImportService | undefined;
    const seen: SeenEnrollment[] = [];
    try {
      const validation = await validateArchive(first, f, uploaded.id);
      const imported = await first.requestImport(
        f.target,
        { validationId: validation.id },
        randomUUID(),
      );
      expect(imported).toMatchObject({ kind: "import", state: "queued" });
      const stored = await f.db.root.query(
        "SELECT import_enrollment_id FROM portability_jobs WHERE id=$1",
        [imported.id],
      );
      expect(stored.rows[0].import_enrollment_id).toBe(enrolled.id);
      expect(stored.rows[0].import_enrollment_id).not.toBe(f.issued.credential);
      await first.stop();
      const freshEnrollment = new RemoteTransferEnrollmentService(
        f.db.pool,
        f.db.jobs,
        f.db.auth,
        { masterKey: f.db.config.hashingKey, https: f.https },
      );
      restarted = portability(
        f,
        originId,
        journal,
        privacy,
        freshEnrollment,
        seen,
      );
      await restarted.tick();
      expect((await restarted.job(f.target, imported.id)).state).toBe(
        "completed",
      );
      expect(await lifecycle(f, f.target.workspaceId)).toBe("active");
      const messages = await f.db.root.query(
        "SELECT count(*)::int AS n FROM messages WHERE workspace_id=$1",
        [f.target.workspaceId],
      );
      expect(messages.rows[0].n).toBeGreaterThan(0);
      const inherited = await f.db.root.query(
        "SELECT sha256,ready_key,byte_size FROM attachments WHERE workspace_id=$1 AND byte_size=4",
        [f.actor.workspaceId],
      );
      const copied = await f.db.root.query(
        "SELECT sha256,ready_key,byte_size FROM attachments WHERE workspace_id=$1 AND byte_size=4",
        [f.target.workspaceId],
      );
      expect(copied.rows.length).toBeGreaterThan(0);
      expect(
        copied.rows.map((row: { sha256: string }) => row.sha256).sort(),
      ).toEqual(
        inherited.rows.map((row: { sha256: string }) => row.sha256).sort(),
      );
      for (const row of copied.rows) {
        const bytes = new Uint8Array(
          await new Response(await f.storage.open(row.ready_key)).arrayBuffer(),
        );
        expect(bytes.byteLength).toBe(4);
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(
          row.sha256,
        );
      }
      const owner = await f.db.root.query(
        "SELECT state,role FROM memberships WHERE id=$1",
        [f.target.membershipId],
      );
      expect(owner.rows[0]).toMatchObject({ state: "active", role: "owner" });
      const receipt = await f.db.root.query(
        "SELECT import_activation_receipt FROM portability_jobs WHERE id=$1",
        [imported.id],
      );
      expect(receipt.rows[0].import_activation_receipt).not.toBeNull();
      expect(seen.length).toBeGreaterThan(0);
      expect(
        seen.every(
          (call) =>
            call.workspaceId === f.target.workspaceId &&
            call.enrollmentId === enrolled.id,
        ),
      ).toBe(true);
      expect(await lifecycle(f, f.actor.workspaceId)).toBe(sourceBefore);
    } finally {
      await first.stop();
      if (restarted) await restarted.stop();
      await upload.stop();
      await privacy.stop();
    }
  });
}, 120000);

test("requestImport before enrollment rejects and leaves both workspaces unchanged", async () => {
  await withEnrolledTransfer(async (f) => {
    const sourceBefore = await lifecycle(f, f.actor.workspaceId);
    const targetBefore = await lifecycle(f, f.target.workspaceId);
    const { originId, journal } = await targetJournal(f);
    const privacy = new PrivacyService(f.db.pool, f.storage, journal, {
      hashingKey: f.db.config.hashingKey,
    });
    const { upload, uploaded } = await uploadArchive(f, originId);
    const service = portability(f, originId, journal, privacy, f.service);
    try {
      const validation = await validateArchive(service, f, uploaded.id);
      await expect(
        service.requestImport(
          f.target,
          { validationId: validation.id },
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: "PORTABILITY_AUTHORITY_REQUIRED" });
      const imports = await f.db.root.query(
        "SELECT count(*)::int AS n FROM portability_jobs WHERE workspace_id=$1 AND kind='import'",
        [f.target.workspaceId],
      );
      expect(imports.rows[0].n).toBe(0);
      expect(await lifecycle(f, f.target.workspaceId)).toBe(targetBefore);
      expect(await lifecycle(f, f.actor.workspaceId)).toBe(sourceBefore);
      expect(targetBefore).toBe("active");
      expect(sourceBefore).toBe("active");
    } finally {
      await service.stop();
      await upload.stop();
      await privacy.stop();
    }
  });
}, 120000);
