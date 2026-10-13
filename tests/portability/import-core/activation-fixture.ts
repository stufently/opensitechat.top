/** SQL capability tests; authority metadata is injected by the trusted job role.
 * These tests do not claim journal/source-runtime authority verification. */
import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import {
  loadActor,
  uploadFixtureArchive,
  validatedJob,
  applyImportAdmission,
  importDimensions,
  quota,
  withTenant,
  claimJob,
  type Db,
} from "./fixture.js";

export async function setup(db: Db, services: { stop(): Promise<void> }[]) {
  await applyImportAdmission(db);
  const actor = await loadActor(db);
  const admin = await loadActor(db, "admin", actor.workspaceId);
  const upload = await uploadFixtureArchive(db, actor, services);
  const validation = await validatedJob(db, actor, upload);
  const job = await withTenant(db.pool, actor.workspaceId, async (tx) => {
    const r = await tx.query<{ id: string }>(
      "SELECT public.portability_prepare_import($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text) AS id",
      [
        validation.jobId,
        randomUUID(),
        actor.membershipId,
        actor.userId,
        upload.requesterHash,
      ],
    );
    const id = r.rows[0]!.id;
    const reserved = await quota.reserve(tx, {
      jobId: id,
      archiveHash: upload.ref.sha256,
      ...importDimensions(validation.measured.result),
    });
    await quota.bindArchive(tx, {
      jobId: id,
      reservationId: reserved.id,
      archiveHash: upload.ref.sha256,
    });
    return id;
  });
  const claimed = await claimJob(db);
  expect(claimed.id).toBe(job);
  const proof = {
    retirementId: randomUUID(),
    sourceArtifactId: randomUUID(),
    archiveObjectId: upload.manifest.archive_id,
    archiveHash: upload.ref.sha256,
    targetWorkspaceId: actor.workspaceId,
    sourceWorkspaceId: upload.manifest.source.workspace_id,
    sourceOriginId: upload.manifest.source.origin_id,
    sourceLedgerId: upload.manifest.source.ledger_id,
    requiredFrom: "2026-01-01T00:00:00.000000Z",
    snapshotAt: upload.manifest.source.snapshot_at,
    snapshotHead: upload.manifest.source.journal_head,
    through: upload.manifest.source.journal_head,
    sourceGateId: null,
  };
  const worker = <T>(
    fn: (
      tx: import("../../../packages/db/src/tenant-transaction.js").TenantTx,
    ) => Promise<T>,
  ) => withTenant(db.jobs, actor.workspaceId, fn);
  const admit = (value = proof) =>
    worker((tx) =>
      tx.query(
        "SELECT public.portability_import_admit($1::uuid,$2::integer,$3::jsonb)",
        [job, claimed.fence, JSON.stringify(value)],
      ),
    );
  return {
    actor,
    admin,
    upload,
    validation,
    job,
    fence: claimed.fence,
    proof,
    worker,
    admit,
  };
}
