/**
 * Import admission using the complete production migration.
 * A missing capability fails rather than being mistaken for an authorization denial.
 * 42501 is only a real denial. Prepare copies the measured validation and does
 * not write business rows or change workspace lifecycle. Quota admission is the
 * real SelfhostProtocolQuota reserve in the same tenant transaction.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { SelfhostProtocolQuota } from "../../../packages/adapters/src/portability/selfhost-protocol-quota.js";
import { withTenant } from "../../../packages/db/src/tenant-transaction.js";
import {
  claimJob,
  completeValidation,
  expectSqlState,
  loadActor,
  readValidatedArchive,
  requestValidation,
  uploadFixtureArchive,
  withImportValidation,
  type PreparedUpload,
  type ValidationActor,
} from "../helpers/import-validation-fixture.js";

type Db = Parameters<Parameters<typeof withImportValidation>[0]>[0];

const quota = new SelfhostProtocolQuota();

type Measured = {
  manifest: unknown;
  result: Record<string, unknown>;
};

function requireNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`measured validation ${label} was not an integer`);
  }
  return value;
}

function requireBytes(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new Error(`measured validation ${label} was not canonical bytes`);
  }
  return value;
}

function importDimensions(result: Record<string, unknown>) {
  const dialogs = result.dialogsByUtcMonth;
  if (!Array.isArray(dialogs)) {
    throw new Error("measured validation dialogsByUtcMonth was not an array");
  }
  const dialogsByUtcMonth = dialogs.map((item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("measured dialog month was not an object");
    }
    const month = (item as { month?: unknown }).month;
    const count = (item as { count?: unknown }).count;
    if (typeof month !== "string" || !/^[0-9]{4}-[0-9]{2}$/.test(month)) {
      throw new Error("measured dialog month was not YYYY-MM");
    }
    return { month, count: requireNumber(count, "dialog count") };
  });
  return {
    kind: "import" as const,
    sites: requireNumber(result.sites, "sites"),
    invitations: requireNumber(result.invitations, "invitations"),
    temporaryBytes: "0",
    materializedBytes: requireBytes(
      result.materialized_file_bytes,
      "materialized_file_bytes",
    ),
    knowledgeSources: requireNumber(
      result.knowledgeSources,
      "knowledgeSources",
    ),
    knowledgeChunks: requireNumber(result.knowledgeChunks, "knowledgeChunks"),
    dialogsByUtcMonth,
  };
}

async function applyImportAdmission(db: Db): Promise<void> {
  const migration = await db.root.query(
    "SELECT 1 FROM schema_migrations WHERE version='0045-portability-import.sql'",
  );
  if (migration.rowCount !== 1) throw new Error("Import migration missing");
}

async function countJobs(
  db: Db,
  workspaceId: string,
  kind: string,
): Promise<number> {
  const row = await db.root.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM public.portability_jobs WHERE workspace_id = $1::uuid AND kind = $2",
    [workspaceId, kind],
  );
  return row.rows[0]?.n ?? 0;
}

async function validatedJob(
  db: Db,
  actor: ValidationActor,
  upload: PreparedUpload,
): Promise<{ jobId: string; measured: Measured }> {
  const jobId = await requestValidation(
    db,
    actor,
    upload.ref.id,
    upload.ref.sha256,
    randomUUID(),
    upload.requesterHash,
  );
  const claimed = await claimJob(db);
  const measured = await readValidatedArchive(upload, actor.email);
  await completeValidation(
    db,
    actor.workspaceId,
    jobId,
    claimed.fence,
    measured.manifest,
    measured.result,
  );
  return { jobId, measured };
}

test("a measured valid archive prepares one queued import and a stable quota reservation", async () => {
  await withImportValidation(async (db, services) => {
    await applyImportAdmission(db);
    const actor = await loadActor(db);
    const upload = await uploadFixtureArchive(db, actor, services, true);
    const { jobId, measured } = await validatedJob(db, actor, upload);
    expect(measured.result.valid).toBe(true);
    const otherUpload = await uploadFixtureArchive(db, actor, services, true);
    const other = await validatedJob(db, actor, otherUpload);
    const idempotency = randomUUID();
    const requesterHash = upload.requesterHash;
    const first = await withTenant(db.pool, actor.workspaceId, async (tx) => {
      const created = await tx.query<{ id: string }>(
        `SELECT public.portability_prepare_import(
           $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text
         ) AS id`,
        [jobId, idempotency, actor.membershipId, actor.userId, requesterHash],
      );
      const importId = created.rows[0]?.id;
      if (typeof importId !== "string")
        throw new Error("prepare import returned no job");
      const reserved = await quota.reserve(tx, {
        jobId: importId,
        archiveHash: upload.ref.sha256,
        ...importDimensions(measured.result),
      });
      return { importId, reservationId: reserved.id };
    });
    const row = await db.root.query<{
      kind: string;
      state: string;
      phase: string;
      archive_ref: string;
      validation_manifest: unknown;
      validation_result: unknown;
      protocol_quota: {
        kind?: string;
        state?: string;
        reservationId?: string;
      } | null;
      quota_reservation_id: string | null;
    }>(
      `SELECT kind, state, phase, archive_ref::text AS archive_ref,
              validation_manifest, validation_result, protocol_quota,
              quota_reservation_id::text AS quota_reservation_id
         FROM public.portability_jobs WHERE id = $1::uuid`,
      [first.importId],
    );
    expect(row.rows[0]).toMatchObject({
      kind: "import",
      state: "queued",
      phase: "admit",
      archive_ref: upload.ref.id,
      quota_reservation_id: first.reservationId,
    });
    expect(row.rows[0]?.validation_manifest).toEqual(measured.manifest);
    expect(row.rows[0]?.validation_result).toEqual(measured.result);
    expect(row.rows[0]?.protocol_quota).toMatchObject({
      kind: "import",
      state: "reserved",
      reservationId: first.reservationId,
    });
    const sites = await db.root.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.sites WHERE workspace_id = $1::uuid",
      [actor.workspaceId],
    );
    const rows = await db.root.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.portability_rows",
    );
    const life = await db.root.query<{ lifecycle: string }>(
      "SELECT lifecycle FROM public.workspaces WHERE id = $1::uuid",
      [actor.workspaceId],
    );
    expect(sites.rows[0]?.n).toBe(0);
    expect(rows.rows[0]?.n).toBe(0);
    expect(life.rows[0]?.lifecycle).toBe("active");
    const again = await withTenant(db.pool, actor.workspaceId, async (tx) => {
      const created = await tx.query<{ id: string }>(
        `SELECT public.portability_prepare_import(
           $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text
         ) AS id`,
        [jobId, idempotency, actor.membershipId, actor.userId, requesterHash],
      );
      const importId = created.rows[0]?.id;
      if (typeof importId !== "string")
        throw new Error("prepare import returned no job");
      const reserved = await quota.reserve(tx, {
        jobId: importId,
        archiveHash: upload.ref.sha256,
        ...importDimensions(measured.result),
      });
      return { importId, reservationId: reserved.id };
    });
    expect(again).toEqual(first);
    expect(await countJobs(db, actor.workspaceId, "import")).toBe(1);
    await expectSqlState(
      () =>
        withTenant(db.pool, actor.workspaceId, (tx) =>
          tx.query(
            `SELECT public.portability_prepare_import(
               $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text
             )`,
            [
              other.jobId,
              idempotency,
              actor.membershipId,
              actor.userId,
              otherUpload.requesterHash,
            ],
          ),
        ),
      "23505",
    );
    expect(await countJobs(db, actor.workspaceId, "import")).toBe(1);
    const validation = await db.root.query<{ state: string; phase: string }>(
      "SELECT state, phase FROM public.portability_jobs WHERE id = $1::uuid",
      [jobId],
    );
    expect(validation.rows[0]).toEqual({ state: "completed", phase: "done" });
  });
});

test("a foreign validation and an active agent are denied and leave no import job", async () => {
  await withImportValidation(async (db, services) => {
    await applyImportAdmission(db);
    const owner = await loadActor(db);
    const upload = await uploadFixtureArchive(db, owner, services, true);
    const { jobId } = await validatedJob(db, owner, upload);
    const foreign = await loadActor(db);
    const agent = await loadActor(db, "agent", owner.workspaceId);
    expect(agent.role).toBe("agent");
    await expectSqlState(
      () =>
        withTenant(db.pool, foreign.workspaceId, (tx) =>
          tx.query(
            `SELECT public.portability_prepare_import(
               $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text
             )`,
            [
              jobId,
              randomUUID(),
              foreign.membershipId,
              foreign.userId,
              upload.requesterHash,
            ],
          ),
        ),
      "42501",
    );
    await expectSqlState(
      () =>
        withTenant(db.pool, owner.workspaceId, (tx) =>
          tx.query(
            `SELECT public.portability_prepare_import(
               $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text
             )`,
            [
              jobId,
              randomUUID(),
              agent.membershipId,
              agent.userId,
              upload.requesterHash,
            ],
          ),
        ),
      "42501",
    );
    expect(await countJobs(db, owner.workspaceId, "import")).toBe(0);
    expect(await countJobs(db, foreign.workspaceId, "import")).toBe(0);
  });
});

test("an incomplete validation and an invalid archive are denied", async () => {
  await withImportValidation(async (db, services) => {
    await applyImportAdmission(db);
    const actor = await loadActor(db);
    const invalidUpload = await uploadFixtureArchive(
      db,
      actor,
      services,
      false,
    );
    const invalid = await validatedJob(db, actor, invalidUpload);
    expect(invalid.measured.result.valid).toBe(false);
    const openUpload = await uploadFixtureArchive(db, actor, services, true);
    const incompleteId = await requestValidation(
      db,
      actor,
      openUpload.ref.id,
      openUpload.ref.sha256,
      randomUUID(),
      openUpload.requesterHash,
    );
    await expectSqlState(
      () =>
        withTenant(db.pool, actor.workspaceId, (tx) =>
          tx.query(
            `SELECT public.portability_prepare_import(
               $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text
             )`,
            [
              incompleteId,
              randomUUID(),
              actor.membershipId,
              actor.userId,
              openUpload.requesterHash,
            ],
          ),
        ),
      "42501",
    );
    await expectSqlState(
      () =>
        withTenant(db.pool, actor.workspaceId, (tx) =>
          tx.query(
            `SELECT public.portability_prepare_import(
               $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text
             )`,
            [
              invalid.jobId,
              randomUUID(),
              actor.membershipId,
              actor.userId,
              invalidUpload.requesterHash,
            ],
          ),
        ),
      "42501",
    );
    expect(await countJobs(db, actor.workspaceId, "import")).toBe(0);
  });
});

test("a target workspace that already has a site is denied", async () => {
  await withImportValidation(async (db, services) => {
    await applyImportAdmission(db);
    const actor = await loadActor(db);
    const upload = await uploadFixtureArchive(db, actor, services, true);
    const { jobId } = await validatedJob(db, actor, upload);
    await withTenant(db.pool, actor.workspaceId, async (tx) => {
      await tx.query(
        "INSERT INTO public.sites(workspace_id, name) VALUES ($1::uuid, $2)",
        [actor.workspaceId, "Admission"],
      );
    });
    const sites = await db.root.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.sites WHERE workspace_id = $1::uuid",
      [actor.workspaceId],
    );
    expect(sites.rows[0]?.n).toBe(1);
    await expectSqlState(
      () =>
        withTenant(db.pool, actor.workspaceId, (tx) =>
          tx.query(
            `SELECT public.portability_prepare_import(
               $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text
             )`,
            [
              jobId,
              randomUUID(),
              actor.membershipId,
              actor.userId,
              upload.requesterHash,
            ],
          ),
        ),
      "42501",
    );
    expect(await countJobs(db, actor.workspaceId, "import")).toBe(0);
  });
});

test("saas mode admits a prepared import inside free caps before activation", async () => {
  await withImportValidation(async (db, services) => {
    await applyImportAdmission(db);
    const actor = await loadActor(db);
    const upload = await uploadFixtureArchive(db, actor, services, true);
    const { jobId, measured } = await validatedJob(db, actor, upload);
    expect(measured.result.valid).toBe(true);
    const usersBefore = await db.root.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM public."user"',
    );
    await db.root.query(
      "UPDATE public.workspaces SET mode = 'saas' WHERE id = $1::uuid",
      [actor.workspaceId],
    );
    const idempotency = randomUUID();
    const dimensions = importDimensions(measured.result);
    const admitted = await withTenant(
      db.pool,
      actor.workspaceId,
      async (tx) => {
        const created = await tx.query<{ id: string }>(
          `SELECT public.portability_prepare_import(
           $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text
         ) AS id`,
          [
            jobId,
            idempotency,
            actor.membershipId,
            actor.userId,
            upload.requesterHash,
          ],
        );
        const importId = created.rows[0]?.id;
        if (typeof importId !== "string")
          throw new Error("prepare import returned no job");
        const reserved = await quota.reserve(tx, {
          jobId: importId,
          archiveHash: upload.ref.sha256,
          ...dimensions,
        });
        await quota.bindArchive(tx, {
          reservationId: reserved.id,
          jobId: importId,
          archiveHash: upload.ref.sha256,
        });
        return { importId, reservationId: reserved.id };
      },
    );
    expect(await countJobs(db, actor.workspaceId, "import")).toBe(1);
    const row = await db.root.query<{
      protocol_quota: {
        state?: string;
        dimensions?: Record<string, unknown>;
        boundArchiveHash?: string;
      } | null;
    }>(
      `SELECT protocol_quota
         FROM public.portability_jobs WHERE id = $1::uuid`,
      [admitted.importId],
    );
    expect(row.rows[0]?.protocol_quota).toMatchObject({
      state: "reserved",
      reservationId: admitted.reservationId,
      boundArchiveHash: upload.ref.sha256,
      dimensions,
    });
    const owner = await db.root.query<{ role: string; state: string }>(
      `SELECT role, state FROM public.memberships
        WHERE id = $1::uuid AND workspace_id = $2::uuid AND user_id = $3`,
      [actor.membershipId, actor.workspaceId, actor.userId],
    );
    expect(owner.rows[0]).toEqual({ role: "owner", state: "active" });
    const usersAfter = await db.root.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM public."user"',
    );
    expect(usersAfter.rows[0]?.n).toBe(usersBefore.rows[0]?.n);
    const sites = await db.root.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.sites WHERE workspace_id = $1::uuid",
      [actor.workspaceId],
    );
    expect(sites.rows[0]?.n).toBe(0);
  });
});
