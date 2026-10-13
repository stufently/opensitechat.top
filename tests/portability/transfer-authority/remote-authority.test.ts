import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { expect, test } from "vitest";
import { withTransferTls } from "../helpers/transfer-tls.js";
import { withPublishedTransfer } from "../helpers/project-transfer-fixture.js";
import { ProjectTransferReadAuthority } from "../../../packages/adapters/src/portability/transfer/read-authority.js";
import { registerTransferReadAuthority } from "../../../apps/api/src/routes/transfer-authority.js";
import { SafeTransferHttps } from "../../../packages/adapters/src/portability/transfer/safe-https.js";
import { RemoteTransferEnrollmentService } from "../../../packages/adapters/src/portability/transfer/enrollment.js";
import { withTenant } from "../../../packages/db/src/tenant-transaction.js";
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
import { ENTITY_NAMES } from "../../../packages/domain/src/portability/protocol/archive-types.js";
async function principal(f: any, actor = f.actor) {
  const sessionId = randomUUID(),
    factorId = randomUUID();
  await f.db.auth.query(
    'UPDATE "user" SET "twoFactorEnabled"=true WHERE id=$1',
    [actor.userId],
  );
  await f.db.auth.query(
    'INSERT INTO "twoFactor"(id,secret,"backupCodes","userId",verified)VALUES($1,$2,$3,$4,true)',
    [factorId, "fixture-transfer-factor", "[]", actor.userId],
  );
  await f.db.auth.query(
    `INSERT INTO session(id,"expiresAt",token,"userId")VALUES($1,now()+interval '1 hour',$2,$3)`,
    [sessionId, randomUUID(), actor.userId],
  );
  await f.db.auth.query(
    "INSERT INTO auth_factor_session_proofs(session_id,user_id,factor_id,factor_fingerprint)VALUES($1,$2,$3,encode(digest($4::text,'sha256'),'hex'))",
    [sessionId, actor.userId, factorId, "fixture-transfer-factor"],
  );
  return { userId: actor.userId, sessionId };
}
function scope(f: any) {
  return {
    workspaceId: f.actor.workspaceId,
    gateId: f.gateId,
    artifactId: f.artifactId,
    archiveObjectId: f.objectId,
    archiveHash: f.hash,
    targetWorkspaceId: f.targetWorkspaceId,
  };
}
function source(f: any) {
  return new ProjectTransferReadAuthority(
    f.db.jobs,
    f.db.auth,
    f.gates,
    f.journal,
    {
      originId: f.enrollment.originId,
      ledgerId: f.ledgerId,
      requiredFrom: f.enrollment.requiredFrom,
      gateLedgerId: f.enrollment.gateLedgerId,
      gateRequiredFrom: f.enrollment.gateRequiredFrom,
      hashingKey: f.db.config.hashingKey,
    },
  );
}
function intent(f: any, w = f.actor.workspaceId) {
  return {
    version: 1 as const,
    id: randomUUID(),
    origin_id: f.enrollment.originId,
    workspace_id: w,
    requested_at: new Date().toISOString(),
    subject: { kind: "visitor" as const, visitor_id: randomUUID() },
    command_key_id: randomUUID(),
    deleted_command_hashes: [],
  };
}
async function remoteFixture(fn: (f: any) => Promise<void>) {
  await withPublishedTransfer(async (f) => {
    await withTransferTls(async (tls) => {
      const owner = await principal(f),
        targetOwner = await principal(f, f.target),
        read = source(f);
      registerTransferReadAuthority(tls.app, read);
      await tls.app.listen({ host: "127.0.0.1", port: 0 });
      const https = new SafeTransferHttps({
        resolve: async () => [{ address: "8.8.8.8", family: 4 }],
        request: tls.request,
      });
      const service = new RemoteTransferEnrollmentService(
        f.db.pool,
        f.db.jobs,
        f.db.auth,
        { masterKey: f.db.config.hashingKey, https },
      );
      const issued = await read.issue(owner, scope(f));
      await fn({ ...f, tls, https, owner, targetOwner, read, service, issued });
    });
  });
}
test("explicit HTTPS enrollment stores only KEK ciphertext and pins source artifact/target while allowing unrelated workspace activity", async () => {
  await remoteFixture(async (f) => {
    const own = intent(f);
    await f.journal.appendAndSync(own);
    await expect(
      f.service.enroll(
        { ...f.targetOwner, userId: randomUUID() },
        {
          workspaceId: f.target.workspaceId,
          sourceUrl: f.tls.origin,
          credential: f.issued.credential,
        },
      ),
    ).rejects.toMatchObject({ code: "FRESH_MFA_REQUIRED" });
    const enrolled = await f.service.enroll(f.targetOwner, {
      workspaceId: f.target.workspaceId,
      sourceUrl: f.tls.origin,
      credential: f.issued.credential,
    });
    const stored = (
      await f.db.root.query(
        "SELECT config FROM portability_transfer_enrollments WHERE id=$1",
        [enrolled.id],
      )
    ).rows[0].config;
    expect(JSON.stringify(stored).includes(f.issued.credential)).toBe(false);
    expect(stored.proof.sourceArtifactId).toBe(f.artifactId);
    await expect(
      f.service.authorityFor(f.actor.workspaceId, enrolled.id),
    ).rejects.toThrow();
    const wrongKey = new RemoteTransferEnrollmentService(
      f.db.pool,
      f.db.jobs,
      f.db.auth,
      { masterKey: "wrong-fixture-key", https: f.https },
    );
    await expect(
      wrongKey.authorityFor(f.target.workspaceId, enrolled.id),
    ).rejects.toThrow();
    const authority = await f.service.authorityFor(
      f.target.workspaceId,
      enrolled.id,
    );
    const request = {
      targetWorkspaceId: f.target.workspaceId,
      archiveObjectId: f.objectId,
      archiveHash: f.hash,
    };
    await expect(
      authority.acquire({ ...request, targetWorkspaceId: randomUUID() }),
    ).rejects.toThrow();
    await expect(
      authority.acquire({ ...request, archiveObjectId: randomUUID() }),
    ).rejects.toThrow();
    const binding = await authority.acquire(request);
    try {
      const records = [];
      for await (const record of binding.records()) records.push(record);
      expect(records.map((x) => x.intent.id)).toEqual([own.id]);
      const other = (await f.db.member()).actor;
      await f.journal.appendAndSync(intent(f, other.workspaceId));
      await binding.assertCurrent();
      await f.journal.appendAndSync(intent(f));
      await expect(binding.assertCurrent()).rejects.toThrow();
    } finally {
      await binding.close();
    }
    await expect(binding.assertCurrent()).rejects.toThrow();
    const rotated = await f.read.issue(f.owner, scope(f));
    await expect(authority.acquire(request)).rejects.toThrow();
    const renewed = await f.service.enroll(f.targetOwner, {
      workspaceId: f.target.workspaceId,
      sourceUrl: f.tls.origin,
      credential: rotated.credential,
      enrollmentId: enrolled.id,
    });
    expect(renewed.id).toBe(enrolled.id);
    const current = await (
      await f.service.authorityFor(f.target.workspaceId, enrolled.id)
    ).acquire(request);
    await current.close();
    await f.service.remove(f.targetOwner, {
      workspaceId: f.target.workspaceId,
      enrollmentId: enrolled.id,
    });
    await expect(
      f.service.authorityFor(f.target.workspaceId, enrolled.id),
    ).rejects.toThrow();
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM portability_transfer_gates WHERE id=$1",
          [f.gateId],
        )
      ).rows[0].state,
    ).toBe("ready");
  });
}, 120000);
test("real TLS enrolled authority drives a 22-family selfhost ZIP import then explicit source Owner attestation", async () => {
  await remoteFixture(async (f) => {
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
    const enrolled = await f.service.enroll(f.targetOwner, {
      workspaceId: f.target.workspaceId,
      sourceUrl: f.tls.origin,
      credential: f.issued.credential,
    });
    let authority = await f.service.authorityFor(
      f.target.workspaceId,
      enrolled.id,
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
        authority: { acquire: (input) => authority.acquire(input) },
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
      const admitted = await authority.acquire({
        targetWorkspaceId: f.target.workspaceId,
        archiveObjectId: f.objectId,
        archiveHash: f.hash,
      });
      try {
        await withTenant(f.db.jobs, f.target.workspaceId, (tx) =>
          tx.query("SELECT portability_import_admit($1,$2,$3::jsonb)", [
            id,
            claimed.fence,
            admitted.proof,
          ]),
        );
      } finally {
        await admitted.close();
      }
      // Actual admission has made target business resources invisible/importing.
      expect(
        (
          await f.db.root.query(
            "SELECT lifecycle FROM workspaces WHERE id=$1",
            [f.target.workspaceId],
          )
        ).rows[0].lifecycle,
      ).toBe("importing");
      const replacement = await f.read.issue(f.owner, scope(f));
      await expect(
        f.service.enroll(f.targetOwner, {
          workspaceId: f.target.workspaceId,
          sourceUrl: f.tls.origin,
          credential: replacement.credential,
        }),
      ).rejects.toMatchObject({ code: "FRESH_MFA_REQUIRED" });
      await expect(
        f.service.enroll(f.targetOwner, {
          workspaceId: f.target.workspaceId,
          sourceUrl: "https://changed.example",
          credential: replacement.credential,
          enrollmentId: enrolled.id,
        }),
      ).rejects.toMatchObject({ code: "TRANSFER_ENROLLMENT_DENIED" });
      await f.service.enroll(f.targetOwner, {
        workspaceId: f.target.workspaceId,
        sourceUrl: f.tls.origin,
        credential: replacement.credential,
        enrollmentId: enrolled.id,
      });
      authority = await f.service.authorityFor(
        f.target.workspaceId,
        enrolled.id,
      );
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

      await f.read.attestTargetImported(f.owner, {
        ...scope(f),
        replayedThrough: job.import_authority.through,
      });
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
    } finally {
      await runner.stop();
      await upload.stop();
      await privacy.stop();
    }
  });
}, 120000);
