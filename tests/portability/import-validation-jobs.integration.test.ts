/**
 * Validation job contract. db/import-validation.sql is still a stub.
 * A missing function is SQLSTATE 42883 and these tests fail. 42501 is only a real denial.
 * Manifest source claims stay untrusted. Completing validation does not activate an import.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { ENTITY_NAMES } from "../../packages/domain/src/portability/protocol/archive-types.js";
import {
  CONTEXT_KEYS,
  RESULT_KEYS,
  SOURCE_LEDGER,
  SOURCE_ORIGIN,
  SOURCE_WORKSPACE,
  claimJob,
  completeValidation,
  expectSqlState,
  loadActor,
  readValidatedArchive,
  requestValidation,
  uploadFixtureArchive,
  withImportValidation,
  workerContext,
  type PreparedUpload,
  type ValidationActor,
} from "./helpers/import-validation-fixture.js";

type Db = Parameters<Parameters<typeof withImportValidation>[0]>[0];

const TEN_GIB = 10n * 1024n * 1024n * 1024n;
const REQUEST =
  "public.portability_request_validation(uuid,text,uuid,uuid,text,text)";
const CONTEXT = "public.portability_import_worker_context(uuid,integer)";
const COMPLETE =
  "public.portability_complete_validation(uuid,integer,jsonb,jsonb)";

function otherHash(hash: string): string {
  return hash.slice(0, 63) + (hash.endsWith("0") ? "1" : "0");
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

async function activationSnapshot(db: Db, workspaceId: string) {
  const [sites, life, imports, rows, users, memberships, source] =
    await Promise.all([
      db.root.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM public.sites WHERE workspace_id = $1::uuid",
        [workspaceId],
      ),
      db.root.query<{ lifecycle: string }>(
        "SELECT lifecycle FROM public.workspaces WHERE id = $1::uuid",
        [workspaceId],
      ),
      db.root.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM public.portability_jobs WHERE kind = 'import'",
      ),
      db.root.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM public.portability_rows",
      ),
      db.root.query<{ n: number }>('SELECT count(*)::int AS n FROM "user"'),
      db.root.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM public.memberships",
      ),
      db.root.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM public.workspaces WHERE id = $1::uuid",
        [SOURCE_WORKSPACE],
      ),
    ]);
  return {
    sites: sites.rows[0]?.n ?? -1,
    lifecycle: life.rows[0]?.lifecycle ?? "",
    imports: imports.rows[0]?.n ?? -1,
    rows: rows.rows[0]?.n ?? -1,
    users: users.rows[0]?.n ?? -1,
    memberships: memberships.rows[0]?.n ?? -1,
    sourceWorkspace: source.rows[0]?.n ?? -1,
  };
}

async function publicStatus(
  db: Db,
  actor: ValidationActor,
  jobId: string,
): Promise<Record<string, unknown>> {
  return withTenant(db.pool, actor.workspaceId, async (tx) => {
    const result = await tx.query<{ status: Record<string, unknown> | null }>(
      "SELECT public.portability_job_status($1::uuid, $2::uuid, $3::text) AS status",
      [jobId, actor.membershipId, actor.userId],
    );
    const status = result.rows[0]?.status;
    if (
      status === null ||
      typeof status !== "object" ||
      Array.isArray(status)
    ) {
      throw new Error("validation status was not an object");
    }
    return status;
  });
}

function assertNoPrivateMaterial(
  value: unknown,
  upload: PreparedUpload,
  actor: ValidationActor,
): void {
  const text = JSON.stringify(value);
  expect(text.includes(upload.objectKey)).toBe(false);
  expect(text.includes(actor.email)).toBe(false);
  expect(text.includes(actor.userId)).toBe(false);
  expect(text.includes(SOURCE_WORKSPACE)).toBe(false);
  expect(text.includes(SOURCE_ORIGIN)).toBe(false);
  expect(text.includes(SOURCE_LEDGER)).toBe(false);
  expect(text.includes("SECRET_PAYLOAD_TOKEN")).toBe(false);
  expect(text.includes("preparation")).toBe(false);
}

function assertClosedResult(
  result: Record<string, unknown>,
  archiveHash: string,
): void {
  expect(Object.keys(result).sort()).toEqual([...RESULT_KEYS].sort());
  expect(result.archive_hash).toBe(archiveHash);
  expect(result.schema_version).toBe("1.0");
  expect(typeof result.valid).toBe("boolean");
  const counts = result.counts as Record<string, number>;
  expect(Object.keys(counts).sort()).toEqual([...ENTITY_NAMES].sort());
  for (const name of ENTITY_NAMES) {
    expect(Number.isSafeInteger(counts[name])).toBe(true);
    expect(counts[name]).toBeGreaterThanOrEqual(0);
  }
  expect(result.expanded_bytes).toMatch(/^(0|[1-9][0-9]*)$/);
  expect(result.materialized_file_bytes).toMatch(/^(0|[1-9][0-9]*)$/);
  expect(BigInt(String(result.expanded_bytes)) <= TEN_GIB).toBe(true);
  expect(BigInt(String(result.materialized_file_bytes)) <= TEN_GIB).toBe(true);
  expect(result.dialogsByUtcMonth).toEqual([]);
  expect(result.warnings).toEqual([]);
  const errors = result.errors as {
    code: string;
    entry?: string;
    line?: number;
  }[];
  expect(Array.isArray(errors)).toBe(true);
  expect(errors.length).toBeLessThanOrEqual(100);
  for (const issue of errors) {
    expect(issue.code).toMatch(/^[a-z0-9_]+$/);
    expect(JSON.stringify(issue).includes("SECRET_PAYLOAD_TOKEN")).toBe(false);
    if (issue.line !== undefined)
      expect(Number.isSafeInteger(issue.line)).toBe(true);
  }
}

async function storedValidation(db: Db, jobId: string) {
  const row = await db.root.query<{
    state: string;
    phase: string;
    lease_until: Date | null;
    validation_manifest: { source?: { workspace_id?: string } };
    validation_result: Record<string, unknown>;
    safe_error: string | null;
  }>(
    `SELECT state, phase, lease_until, validation_manifest, validation_result, safe_error
       FROM public.portability_jobs WHERE id = $1::uuid`,
    [jobId],
  );
  return row.rows[0];
}

test("request, claim, measured ZIP validation, and complete leave the target idle", async () => {
  await withImportValidation(async (db, services) => {
    const actor = await loadActor(db);
    expect(actor.workspaceId).not.toBe(SOURCE_WORKSPACE);
    const before = await activationSnapshot(db, actor.workspaceId);
    const upload = await uploadFixtureArchive(db, actor, services, true);
    const idempotency = randomUUID();
    const jobId = await requestValidation(
      db,
      actor,
      upload.ref.id,
      upload.ref.sha256,
      idempotency,
      upload.requesterHash,
    );
    const queued = await db.root.query<{ fence: number }>(
      "SELECT fence FROM public.portability_jobs WHERE id = $1::uuid AND kind = 'validate'",
      [jobId],
    );
    await expectSqlState(
      () =>
        workerContext(db, actor.workspaceId, jobId, queued.rows[0]?.fence ?? 0),
      "42501",
    );
    const claimed = await claimJob(db);
    expect(claimed).toEqual({
      workspace_id: actor.workspaceId,
      id: jobId,
      fence: (queued.rows[0]?.fence ?? 0) + 1,
    });
    const context = await workerContext(
      db,
      actor.workspaceId,
      jobId,
      claimed.fence,
    );
    expect(Object.keys(context).sort()).toEqual([...CONTEXT_KEYS].sort());
    expect(context).toMatchObject({
      id: jobId,
      workspace_id: actor.workspaceId,
      kind: "validate",
      state: "running",
      archive_ref: upload.ref.id,
      archive_hash: upload.ref.sha256,
      object_key: upload.objectKey,
      bytes: upload.ref.compressed_bytes,
      requester_membership_id: actor.membershipId,
      target_owner_email: actor.email,
    });
    expect(context.phase).not.toBe("done");
    await expectSqlState(
      () => workerContext(db, actor.workspaceId, randomUUID(), claimed.fence),
      "42501",
    );
    const measured = await readValidatedArchive(
      upload,
      String(context.target_owner_email),
    );
    expect(measured.manifest.source.workspace_id).toBe(SOURCE_WORKSPACE);
    assertClosedResult(measured.result, upload.ref.sha256);
    expect(measured.result.valid).toBe(true);
    expect(measured.result.counts).toMatchObject({ workspace: 1 });
    await completeValidation(
      db,
      actor.workspaceId,
      jobId,
      claimed.fence,
      measured.manifest,
      measured.result,
    );
    const stored = await storedValidation(db, jobId);
    expect(stored?.state).toBe("completed");
    expect(stored?.phase).toBe("done");
    expect(stored?.lease_until).toBeNull();
    expect(stored?.validation_manifest.source?.workspace_id).toBe(
      SOURCE_WORKSPACE,
    );
    expect(stored?.validation_result).toEqual(measured.result);
    expect(stored?.safe_error).toBeNull();
    const status = await publicStatus(db, actor, jobId);
    expect(status).toMatchObject({
      id: jobId,
      kind: "validate",
      state: "completed",
      download_ready: false,
    });
    expect((status.progress as { phase?: string }).phase).toBe("done");
    expect(Object.hasOwn(status, "object_key")).toBe(false);
    expect(Object.hasOwn(status, "target_owner_email")).toBe(false);
    assertNoPrivateMaterial(status, upload, actor);
    expect(await activationSnapshot(db, actor.workspaceId)).toEqual(before);
  });
});

test("one idempotency key is one validation job, before and after complete", async () => {
  await withImportValidation(async (db, services) => {
    const actor = await loadActor(db);
    const upload = await uploadFixtureArchive(db, actor, services, true);
    const other = await uploadFixtureArchive(db, actor, services, true);
    const idempotency = randomUUID();
    const first = await requestValidation(
      db,
      actor,
      upload.ref.id,
      upload.ref.sha256,
      idempotency,
      upload.requesterHash,
    );
    const second = await requestValidation(
      db,
      actor,
      upload.ref.id,
      upload.ref.sha256,
      idempotency,
      upload.requesterHash,
    );
    expect(second).toBe(first);
    const claimed = await claimJob(db);
    const measured = await readValidatedArchive(upload, actor.email);
    await completeValidation(
      db,
      actor.workspaceId,
      first,
      claimed.fence,
      measured.manifest,
      measured.result,
    );
    const after = await requestValidation(
      db,
      actor,
      upload.ref.id,
      upload.ref.sha256,
      idempotency,
      upload.requesterHash,
    );
    expect(after).toBe(first);
    await expectSqlState(
      () =>
        requestValidation(
          db,
          actor,
          upload.ref.id,
          otherHash(upload.ref.sha256),
          idempotency,
          upload.requesterHash,
        ),
      "23505",
    );
    await expectSqlState(
      () =>
        requestValidation(
          db,
          actor,
          other.ref.id,
          other.ref.sha256,
          idempotency,
          upload.requesterHash,
        ),
      "23505",
    );
    expect(await countJobs(db, actor.workspaceId, "validate")).toBe(1);
  });
});

test("a foreign workspace upload and an agent are denied with no validation job", async () => {
  await withImportValidation(async (db, services) => {
    const owner = await loadActor(db);
    const upload = await uploadFixtureArchive(db, owner, services, true);
    const foreign = await loadActor(db);
    const agent = await loadActor(db, "agent", owner.workspaceId);
    expect(agent.role).toBe("agent");
    const before = await countJobs(db, owner.workspaceId, "validate");
    await expectSqlState(
      () =>
        requestValidation(
          db,
          foreign,
          upload.ref.id,
          upload.ref.sha256,
          randomUUID(),
          upload.requesterHash,
        ),
      "42501",
    );
    await expectSqlState(
      () =>
        requestValidation(
          db,
          agent,
          upload.ref.id,
          upload.ref.sha256,
          randomUUID(),
          upload.requesterHash,
        ),
      "42501",
    );
    expect(await countJobs(db, owner.workspaceId, "validate")).toBe(before);
    expect(await countJobs(db, foreign.workspaceId, "validate")).toBe(0);
  });
});

test("hash mismatch, expiry, and revocation deny validation and do not complete", async () => {
  await withImportValidation(async (db, services) => {
    const actor = await loadActor(db);
    const mismatched = await uploadFixtureArchive(db, actor, services, true);
    const expired = await uploadFixtureArchive(db, actor, services, true);
    const revoked = await uploadFixtureArchive(db, actor, services, true);
    await db.root.query(
      "UPDATE public.portability_jobs SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid",
      [expired.uploadJobId],
    );
    await db.root.query(
      "UPDATE public.portability_jobs SET state = 'revoked', phase = 'cleanup', lease_until = NULL WHERE id = $1::uuid",
      [revoked.uploadJobId],
    );
    await expectSqlState(
      () =>
        requestValidation(
          db,
          actor,
          mismatched.ref.id,
          otherHash(mismatched.ref.sha256),
          randomUUID(),
          mismatched.requesterHash,
        ),
      "42501",
    );
    await expectSqlState(
      () =>
        requestValidation(
          db,
          actor,
          expired.ref.id,
          expired.ref.sha256,
          randomUUID(),
          expired.requesterHash,
        ),
      "42501",
    );
    await expectSqlState(
      () =>
        requestValidation(
          db,
          actor,
          revoked.ref.id,
          revoked.ref.sha256,
          randomUUID(),
          revoked.requesterHash,
        ),
      "42501",
    );
    expect(await countJobs(db, actor.workspaceId, "validate")).toBe(0);
    const completed = await db.root.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.portability_jobs
        WHERE workspace_id = $1::uuid AND kind = 'validate' AND state = 'completed'`,
      [actor.workspaceId],
    );
    expect(completed.rows[0]?.n).toBe(0);
  });
});

test("tenant cannot read or complete a validation job, and the job role cannot request one", async () => {
  await withImportValidation(async (db, services) => {
    const privileges = await db.root.query<{
      request_tenant: boolean;
      request_job: boolean;
      request_auth: boolean;
      context_job: boolean;
      context_tenant: boolean;
      complete_job: boolean;
      complete_tenant: boolean;
      request_config: string | null;
      context_config: string | null;
      complete_config: string | null;
    }>(
      `SELECT
         has_function_privilege('osc_tenant', $1, 'EXECUTE') AS request_tenant,
         has_function_privilege('osc_job', $1, 'EXECUTE') AS request_job,
         has_function_privilege('osc_auth', $1, 'EXECUTE') AS request_auth,
         has_function_privilege('osc_job', $2, 'EXECUTE') AS context_job,
         has_function_privilege('osc_tenant', $2, 'EXECUTE') AS context_tenant,
         has_function_privilege('osc_job', $3, 'EXECUTE') AS complete_job,
         has_function_privilege('osc_tenant', $3, 'EXECUTE') AS complete_tenant,
         (SELECT proconfig::text FROM pg_proc WHERE oid = $1::regprocedure) AS request_config,
         (SELECT proconfig::text FROM pg_proc WHERE oid = $2::regprocedure) AS context_config,
         (SELECT proconfig::text FROM pg_proc WHERE oid = $3::regprocedure) AS complete_config`,
      [REQUEST, CONTEXT, COMPLETE],
    );
    expect(privileges.rows[0]).toMatchObject({
      request_tenant: true,
      request_job: false,
      request_auth: false,
      context_job: true,
      context_tenant: false,
      complete_job: true,
      complete_tenant: false,
    });
    for (const config of [
      privileges.rows[0]?.request_config,
      privileges.rows[0]?.context_config,
      privileges.rows[0]?.complete_config,
    ]) {
      expect(config ?? "").not.toContain("app.workspace_id");
    }
    const actor = await loadActor(db);
    const upload = await uploadFixtureArchive(db, actor, services, true);
    const jobId = await requestValidation(
      db,
      actor,
      upload.ref.id,
      upload.ref.sha256,
      randomUUID(),
      upload.requesterHash,
    );
    const claimed = await claimJob(db);
    await expectSqlState(
      () =>
        withTenant(db.pool, actor.workspaceId, (tx) =>
          tx.query(
            "SELECT public.portability_import_worker_context($1::uuid, $2::integer)",
            [jobId, claimed.fence],
          ),
        ),
      "42501",
    );
    await expectSqlState(
      () =>
        withTenant(db.pool, actor.workspaceId, (tx) =>
          tx.query(
            "SELECT public.portability_complete_validation($1::uuid, $2::integer, $3::jsonb, $4::jsonb)",
            [
              jobId,
              claimed.fence,
              JSON.stringify(upload.manifest),
              JSON.stringify({}),
            ],
          ),
        ),
      "42501",
    );
    await expectSqlState(
      () =>
        withTenant(db.jobs, actor.workspaceId, (tx) =>
          tx.query(
            `SELECT public.portability_request_validation($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::text)`,
            [
              upload.ref.id,
              upload.ref.sha256,
              randomUUID(),
              actor.membershipId,
              actor.userId,
              upload.requesterHash,
            ],
          ),
        ),
      "42501",
    );
    const still = await db.root.query<{ state: string }>(
      "SELECT state FROM public.portability_jobs WHERE id = $1::uuid",
      [jobId],
    );
    expect(still.rows[0]?.state).toBe("running");
  });
});

test("a stale fence and a suspended requester cannot complete validation", async () => {
  await withImportValidation(async (db, services) => {
    const actor = await loadActor(db);
    const upload = await uploadFixtureArchive(db, actor, services, true);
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
    await expectSqlState(
      () =>
        completeValidation(
          db,
          actor.workspaceId,
          jobId,
          claimed.fence - 1,
          measured.manifest,
          measured.result,
        ),
      "42501",
    );
    await db.root.query(
      "UPDATE public.memberships SET state = 'suspended' WHERE id = $1::uuid",
      [actor.membershipId],
    );
    await expectSqlState(
      () =>
        completeValidation(
          db,
          actor.workspaceId,
          jobId,
          claimed.fence,
          measured.manifest,
          measured.result,
        ),
      "42501",
    );
    await db.root.query(
      "UPDATE public.memberships SET state = 'active' WHERE id = $1::uuid",
      [actor.membershipId],
    );
    await db.root.query(
      "UPDATE public.workspaces SET lifecycle = 'deleting' WHERE id = $1::uuid",
      [actor.workspaceId],
    );
    await expectSqlState(
      () =>
        completeValidation(
          db,
          actor.workspaceId,
          jobId,
          claimed.fence,
          measured.manifest,
          measured.result,
        ),
      "42501",
    );
    const row = await db.root.query<{ state: string; phase: string }>(
      "SELECT state, phase FROM public.portability_jobs WHERE id = $1::uuid",
      [jobId],
    );
    expect(row.rows[0]?.state).toBe("running");
    expect(row.rows[0]?.phase).not.toBe("done");
    expect(await countJobs(db, actor.workspaceId, "import")).toBe(0);
  });
});

test("an unknown result field or a raw issue rolls back and leaves the job running", async () => {
  await withImportValidation(async (db, services) => {
    const actor = await loadActor(db);
    const upload = await uploadFixtureArchive(db, actor, services, true);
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
    await expectSqlState(
      () =>
        completeValidation(
          db,
          actor.workspaceId,
          jobId,
          claimed.fence,
          measured.manifest,
          {
            ...measured.result,
            leaked: "SECRET_PAYLOAD_TOKEN",
          },
        ),
      "22023",
    );
    await expectSqlState(
      () =>
        completeValidation(
          db,
          actor.workspaceId,
          jobId,
          claimed.fence,
          measured.manifest,
          {
            ...measured.result,
            errors: [{ code: "password=SECRET_PAYLOAD_TOKEN" }],
          },
        ),
      "22023",
    );
    const missing = { ...measured.result };
    delete missing.counts;
    await expectSqlState(
      () =>
        completeValidation(
          db,
          actor.workspaceId,
          jobId,
          claimed.fence,
          measured.manifest,
          missing,
        ),
      "22023",
    );
    const running = await db.root.query<{
      state: string;
      validation_result: unknown;
    }>(
      "SELECT state, validation_result FROM public.portability_jobs WHERE id = $1::uuid",
      [jobId],
    );
    expect(running.rows[0]?.state).toBe("running");
    expect(running.rows[0]?.validation_result).toBeNull();
    await completeValidation(
      db,
      actor.workspaceId,
      jobId,
      claimed.fence,
      measured.manifest,
      measured.result,
    );
    const stored = await storedValidation(db, jobId);
    expect(stored?.state).toBe("completed");
    expect(stored?.validation_result).toEqual(measured.result);
    expect(
      JSON.stringify(stored?.validation_result).includes(
        "SECRET_PAYLOAD_TOKEN",
      ),
    ).toBe(false);
  });
});

test("exact completion is idempotent, a changed result conflicts, and invalid stays inactive", async () => {
  await withImportValidation(async (db, services) => {
    const actor = await loadActor(db);
    const before = await activationSnapshot(db, actor.workspaceId);
    const upload = await uploadFixtureArchive(db, actor, services, false);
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
    assertClosedResult(measured.result, upload.ref.sha256);
    expect(measured.result.valid).toBe(false);
    expect((measured.result.errors as unknown[]).length).toBeGreaterThan(0);
    await completeValidation(
      db,
      actor.workspaceId,
      jobId,
      claimed.fence,
      measured.manifest,
      measured.result,
    );
    await completeValidation(
      db,
      actor.workspaceId,
      jobId,
      claimed.fence,
      measured.manifest,
      measured.result,
    );
    const changed = { ...measured.result, valid: true, errors: [] };
    await expectSqlState(
      () =>
        completeValidation(
          db,
          actor.workspaceId,
          jobId,
          claimed.fence,
          measured.manifest,
          changed,
        ),
      "23505",
    );
    await expectSqlState(
      () =>
        completeValidation(
          db,
          actor.workspaceId,
          jobId,
          claimed.fence - 1,
          measured.manifest,
          measured.result,
        ),
      "42501",
    );
    const stored = await storedValidation(db, jobId);
    expect(stored?.state).toBe("completed");
    expect(stored?.phase).toBe("done");
    expect(stored?.lease_until).toBeNull();
    expect(stored?.validation_result.valid).toBe(false);
    expect(stored?.validation_result).toEqual(measured.result);
    const status = await publicStatus(db, actor, jobId);
    assertNoPrivateMaterial(status, upload, actor);
    expect(status.state).toBe("completed");
    expect(await activationSnapshot(db, actor.workspaceId)).toEqual(before);
  });
});
