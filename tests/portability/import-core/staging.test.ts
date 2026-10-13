/** SQL capability tests; authority metadata is injected by the trusted job role.
 * These tests do not claim journal/source-runtime authority verification. */
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import {
  withImportValidation,
  loadActor,
  uploadFixtureArchive,
  validatedJob,
  applyImportAdmission,
  importDimensions,
  quota,
  withTenant,
  claimJob,
  expectSqlState,
  type Db,
} from "./fixture.js";

async function setup(db: Db, services: { stop(): Promise<void> }[]) {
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
    await quota.reserve(tx, {
      jobId: id,
      archiveHash: upload.ref.sha256,
      ...importDimensions(validation.measured.result),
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

test("trusted job admission hides target, retains target members, and seeds stable workspace identity", async () => {
  await withImportValidation(async (db, services) => {
    const f = await setup(db, services);
    await f.admit();
    await f.admit();
    expect(
      (
        await db.root.query("SELECT lifecycle FROM workspaces WHERE id=$1", [
          f.actor.workspaceId,
        ])
      ).rows[0].lifecycle,
    ).toBe("importing");
    expect(
      (
        await db.root.query(
          "SELECT id FROM memberships WHERE workspace_id=$1 AND state='active' ORDER BY id",
          [f.actor.workspaceId],
        )
      ).rows
        .map((x) => x.id)
        .sort(),
    ).toEqual([f.actor.membershipId, f.admin.membershipId].sort());
    const map = await f.worker((tx) =>
      tx.query(
        "SELECT public.portability_import_resolve($1::uuid,$2::integer,$3::text,$4::text) AS id",
        [f.job, f.fence, "workspace", f.proof.sourceWorkspaceId],
      ),
    );
    expect(map.rows[0].id).toBe(f.actor.workspaceId);
    expect(
      (
        await db.root.query(
          "SELECT count(*)::int n FROM sites WHERE workspace_id=$1",
          [f.actor.workspaceId],
        )
      ).rows[0].n,
    ).toBe(0);
    await expectSqlState(
      () =>
        withTenant(db.pool, f.actor.workspaceId, (tx) =>
          tx.query(
            "SELECT public.portability_import_admit($1::uuid,$2::integer,$3::jsonb)",
            [f.job, f.fence, JSON.stringify(f.proof)],
          ),
        ),
      "42501",
    );
    await expectSqlState(
      () =>
        withTenant(db.pool, f.actor.workspaceId, (tx) =>
          tx.query("SELECT * FROM portability_idmaps"),
        ),
      "42501",
    );
  });
});

test("mismatched trusted metadata and altered retirement retries never enter importing", async () => {
  await withImportValidation(async (db, services) => {
    const f = await setup(db, services);
    expect(f.upload.ref.id).not.toBe(f.upload.manifest.archive_id);
    await expectSqlState(
      () => f.admit({ ...f.proof, archiveObjectId: f.upload.ref.id }),
      "42501",
    );
    await expectSqlState(
      () => f.admit({ ...f.proof, archiveObjectId: randomUUID() }),
      "42501",
    );
    await expectSqlState(
      () => f.admit({ ...f.proof, targetWorkspaceId: randomUUID() }),
      "42501",
    );
    expect(
      (
        await db.root.query("SELECT lifecycle FROM workspaces WHERE id=$1", [
          f.actor.workspaceId,
        ])
      ).rows[0].lifecycle,
    ).toBe("active");
    await f.admit();
    await expectSqlState(
      () => f.admit({ ...f.proof, retirementId: randomUUID() }),
      "23505",
    );
  });
});

test("hidden workspace row stages once, rejects changed retry, foreign source identity and stale fence", async () => {
  await withImportValidation(async (db, services) => {
    const f = await setup(db, services);
    await f.admit();
    const payload = {
      id: f.proof.sourceWorkspaceId,
      name: "Imported",
      retention_days: 365,
      pending_retention_days: null,
      retention_delete_after: null,
      created_at: f.proof.snapshotAt,
      updated_at: f.proof.snapshotAt,
    };
    const stage = (body = payload, fence = f.fence) =>
      f.worker((tx) =>
        tx.query(
          "SELECT public.portability_import_stage($1::uuid,$2::integer,$3::text,$4::bigint,$5::jsonb)",
          [f.job, fence, "workspace", "0", JSON.stringify(body)],
        ),
      );
    await stage();
    await stage();
    expect(
      (
        await db.root.query(
          "SELECT count(*)::int n FROM portability_rows WHERE job_id=$1",
          [f.job],
        )
      ).rows[0].n,
    ).toBe(1);
    expect(
      (
        await db.root.query("SELECT name FROM workspaces WHERE id=$1", [
          f.actor.workspaceId,
        ])
      ).rows[0].name,
    ).not.toBe("Imported");
    await expectSqlState(() => stage({ ...payload, name: "Changed" }), "23505");
    await expectSqlState(
      () => stage({ ...payload, id: randomUUID() }),
      "42501",
    );
    await expectSqlState(() => stage(payload, f.fence + 1), "42501");
    await expectSqlState(
      () =>
        f.worker((tx) =>
          tx.query(
            "SELECT public.portability_import_resolve($1::uuid,$2::integer,$3::text,$4::text)",
            [f.job, f.fence, "workspace", randomUUID()],
          ),
        ),
      "42501",
    );
  });
});

test("authority admission rechecks empty target after prepare", async () => {
  await withImportValidation(async (db, services) => {
    const f = await setup(db, services);
    await withTenant(db.pool, f.actor.workspaceId, (tx) =>
      tx.query(
        "INSERT INTO tags(workspace_id,name,normalized_name,color)VALUES($1,'Before','before','#123456')",
        [f.actor.workspaceId],
      ),
    );
    await expectSqlState(() => f.admit(), "42501");
    expect(
      (
        await db.root.query("SELECT lifecycle FROM workspaces WHERE id=$1", [
          f.actor.workspaceId,
        ])
      ).rows[0].lifecycle,
    ).toBe("active");
    expect(
      (
        await db.root.query(
          "SELECT count(*)::int n FROM portability_idmaps WHERE job_id=$1",
          [f.job],
        )
      ).rows[0].n,
    ).toBe(0);
  });
});

test("authority cursor is a canonical decimal string and job context cannot cross tenants", async () => {
  await withImportValidation(async (db, services) => {
    const f = await setup(db, services);
    await expectSqlState(
      () =>
        f.worker((tx) =>
          tx.query(
            "SELECT public.portability_import_admit($1::uuid,$2::integer,$3::jsonb)",
            [
              f.job,
              f.fence,
              JSON.stringify({
                ...f.proof,
                through: { cursor: 0, digest: f.proof.through.digest },
              }),
            ],
          ),
        ),
      "22023",
    );
    const other = await loadActor(db);
    await expectSqlState(
      () =>
        withTenant(db.jobs, other.workspaceId, (tx) =>
          tx.query(
            "SELECT public.portability_import_admit($1::uuid,$2::integer,$3::jsonb)",
            [f.job, f.fence, JSON.stringify(f.proof)],
          ),
        ),
      "42501",
    );
    await f.admit();
    await expectSqlState(
      () =>
        withTenant(db.jobs, other.workspaceId, (tx) =>
          tx.query(
            "SELECT public.portability_import_resolve($1::uuid,$2::integer,$3::text,$4::text)",
            [f.job, f.fence, "workspace", f.proof.sourceWorkspaceId],
          ),
        ),
      "42501",
    );
  });
});

test("timestamp codec keeps year zero and microseconds while refusing normalizing clock inputs", async () => {
  await withImportValidation(async (db) => {
    await applyImportAdmission(db);
    const r = await db.root.query(
      `SELECT extract(year from t)::integer AS year,
      to_char(t AT TIME ZONE 'UTC','MM-DD HH24:MI:SS.US BC') AS rendered
      FROM (SELECT public.portability_import_timestamp($1) t) q`,
      ["0000-02-29T12:34:56.123456Z"],
    );
    expect(r.rows[0]).toEqual({
      year: -1,
      rendered: "02-29 12:34:56.123456 BC",
    });
    await expectSqlState(
      () =>
        db.root.query("SELECT public.portability_import_timestamp($1)", [
          "2026-01-01T24:00:00Z",
        ]),
      "22023",
    );
    await expectSqlState(
      () =>
        db.root.query("SELECT public.portability_import_timestamp($1)", [
          "2026-01-01T23:59:60Z",
        ]),
      "22023",
    );
  });
});
