import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import type { Pool } from "pg";
import {
  withTenant,
  type TenantTx,
} from "../../packages/db/src/tenant-transaction.js";
import { attachmentDatabase } from "./helpers/database.js";
import { applyFragments } from "./helpers/export-provenance-fixture.js";

/**
 * Behavioral gate for the seven self-host quota helpers in
 * SELFHOST-44-QUOTA-CONTRACT.md. The functions are not installed yet.
 * A live 42883 from these calls is the expected red result.
 * Reservation identity is the existing quota_reservation_id column.
 * The granted amount is the existing temporary_byte_cap column.
 */

const TEN_MIB = 10 * 1024 * 1024;
const EIGHT_MIB = 8 * 1024 * 1024;
const TWO_MIB = 2 * 1024 * 1024;
const ONE_MIB = 1024 * 1024;

type Actor = {
  workspaceId: string;
  membershipId: string;
  userId: string;
};

type Disposable = {
  pool: Pool;
  auth: Pool;
  jobs: Pool;
  root: Pool;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  member: (
    role?: "owner" | "agent" | "admin",
    workspaceId?: string,
  ) => Promise<{ actor: Actor }>;
};

function hex64(label: string): string {
  return createHash("sha256").update(label).digest("hex");
}

async function lockWorkspace(tx: TenantTx, workspaceId: string): Promise<void> {
  await tx.query(
    "SELECT id FROM public.workspaces WHERE id = $1::uuid FOR UPDATE",
    [workspaceId],
  );
}

async function configureBudget(
  db: Disposable,
  workspaceId: string,
  bytes: number,
): Promise<void> {
  await withTenant(db.jobs, workspaceId, async (tx) => {
    await tx.query(
      "SELECT public.portability_configure_temp_budget($1::bigint)",
      [bytes],
    );
  });
}

async function prepareUpload(
  db: Disposable,
  actor: Actor,
  jobId: string,
): Promise<void> {
  await withTenant(db.pool, actor.workspaceId, async (tx) => {
    await lockWorkspace(tx, actor.workspaceId);
    await tx.query(
      "SELECT public.portability_prepare_upload($1::uuid, $2::uuid, $3::text, $4::text, $5::text)",
      [
        jobId,
        actor.membershipId,
        actor.userId,
        hex64(`request:${jobId}`),
        hex64(`requester:${actor.userId}`),
      ],
    );
  });
}

async function requestExport(db: Disposable, actor: Actor): Promise<string> {
  return withTenant(db.pool, actor.workspaceId, async (tx) => {
    await lockWorkspace(tx, actor.workspaceId);
    const created = await tx.query<{ id: string }>(
      `SELECT public.portability_request_job(
         'export', $1::text, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid[]
       ) AS id`,
      [
        hex64(`export-request:${actor.workspaceId}`),
        hex64(`export-requester:${actor.userId}`),
        randomUUID(),
        actor.membershipId,
        actor.userId,
        [],
      ],
    );
    return created.rows[0]!.id;
  });
}

async function reserveUpTo(
  db: Disposable,
  actor: Actor,
  jobId: string,
  kind: "upload" | "export",
  maximumBytes: number,
): Promise<{ id: string; reserved_bytes: string }> {
  return withTenant(db.pool, actor.workspaceId, async (tx) => {
    await lockWorkspace(tx, actor.workspaceId);
    const reserved = await tx.query<{ id: string; reserved_bytes: string }>(
      `SELECT id, reserved_bytes::text AS reserved_bytes
         FROM public.portability_selfhost_quota_up_to($1::uuid, $2::text, $3::bigint, $4::text)`,
      [jobId, kind, maximumBytes, null],
    );
    return reserved.rows[0]!;
  });
}

async function jobCap(
  db: Disposable,
  jobId: string,
): Promise<{
  quota_reservation_id: string | null;
  temporary_byte_cap: string | null;
}> {
  const row = await db.root.query<{
    quota_reservation_id: string | null;
    temporary_byte_cap: string | null;
  }>(
    `SELECT quota_reservation_id, temporary_byte_cap::text AS temporary_byte_cap
       FROM public.portability_jobs WHERE id = $1::uuid`,
    [jobId],
  );
  return row.rows[0]!;
}

async function heldBytes(db: Disposable): Promise<string> {
  const row = await db.root.query<{ held: string }>(
    "SELECT coalesce(sum(temporary_byte_cap), 0)::text AS held FROM public.portability_jobs",
  );
  return row.rows[0]!.held;
}

async function insertOlderCap(
  db: Disposable,
  actor: Actor,
  bytes: number,
): Promise<string> {
  const jobId = randomUUID();
  await db.root.query(
    `INSERT INTO public.portability_jobs (
       id, workspace_id, kind, state, phase,
       requester_membership_id, requester_hash, request_hash,
       idempotency_key, site_ids, temporary_byte_cap
     ) VALUES (
       $1::uuid, $2::uuid, 'upload', 'queued', 'admit',
       $3::uuid, $4::text, $5::text,
       $6::uuid, '{}'::uuid[], $7::bigint
     )`,
    [
      jobId,
      actor.workspaceId,
      actor.membershipId,
      hex64(`old-requester:${jobId}`),
      hex64(`old-request:${jobId}`),
      randomUUID(),
      bytes,
    ],
  );
  return jobId;
}

async function useDatabase(
  run: (db: Disposable) => Promise<void>,
): Promise<void> {
  const db = attachmentDatabase() as Disposable;
  await db.start();
  try {
    await applyFragments(db.root);

    await run(db);
  } finally {
    await db.stop();
  }
}

test("selfhost temporary budget grants 8MiB, then 2MiB, then P0001", async () => {
  await useDatabase(async (db) => {
    const first = (await db.member("owner")).actor;
    const second = (await db.member("owner")).actor;
    const third = (await db.member("owner")).actor;
    await configureBudget(db, first.workspaceId, TEN_MIB);

    const uploadJob = randomUUID();
    await prepareUpload(db, first, uploadJob);
    const upload = await reserveUpTo(db, first, uploadJob, "upload", EIGHT_MIB);
    expect(upload.reserved_bytes).toBe(String(EIGHT_MIB));
    expect(await jobCap(db, uploadJob)).toEqual({
      quota_reservation_id: upload.id,
      temporary_byte_cap: String(EIGHT_MIB),
    });

    const exportJob = await requestExport(db, second);
    const exported = await reserveUpTo(
      db,
      second,
      exportJob,
      "export",
      EIGHT_MIB,
    );
    expect(exported.reserved_bytes).toBe(String(TWO_MIB));
    expect(exported.id).not.toBe(upload.id);
    expect(await jobCap(db, exportJob)).toEqual({
      quota_reservation_id: exported.id,
      temporary_byte_cap: String(TWO_MIB),
    });
    expect(await heldBytes(db)).toBe(String(TEN_MIB));

    const blockedJob = randomUUID();
    await prepareUpload(db, third, blockedJob);
    await expect(
      reserveUpTo(db, third, blockedJob, "upload", EIGHT_MIB),
    ).rejects.toMatchObject({
      code: "P0001",
      message: expect.stringMatching(/insufficient_capacity/),
    });
    expect(await jobCap(db, blockedJob)).toEqual({
      quota_reservation_id: null,
      temporary_byte_cap: null,
    });
    expect(await heldBytes(db)).toBe(String(TEN_MIB));
  });
}, 120_000);

test("the same requested maximum replays one cap and a different maximum conflicts", async () => {
  await useDatabase(async (db) => {
    const actor = (await db.member("owner")).actor;
    await configureBudget(db, actor.workspaceId, TEN_MIB);
    const jobId = randomUUID();
    await prepareUpload(db, actor, jobId);
    const first = await reserveUpTo(db, actor, jobId, "upload", EIGHT_MIB);
    const replay = await reserveUpTo(db, actor, jobId, "upload", EIGHT_MIB);
    expect(replay).toEqual(first);
    expect(await jobCap(db, jobId)).toEqual({
      quota_reservation_id: first.id,
      temporary_byte_cap: String(EIGHT_MIB),
    });

    await expect(
      reserveUpTo(db, actor, jobId, "upload", EIGHT_MIB + 1),
    ).rejects.toMatchObject({
      code: "23505",
    });
    expect(await jobCap(db, jobId)).toEqual({
      quota_reservation_id: first.id,
      temporary_byte_cap: String(EIGHT_MIB),
    });
  });
}, 120_000);

test("a SaaS up-to honors the shared technical budget", async () => {
  await useDatabase(async (db) => {
    const owner = (await db.member("owner")).actor;
    await db.root.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [
      owner.userId,
    ]);
    const created = await db.auth.query<{ id: string }>(
      "SELECT create_workspace($1, $2, 'saas') AS id",
      [owner.userId, "Quota SaaS"],
    );
    const workspaceId = created.rows[0]!.id;
    const mode = await db.root.query<{ mode: string }>(
      "SELECT mode FROM public.workspaces WHERE id = $1::uuid",
      [workspaceId],
    );
    expect(mode.rows[0]!.mode).toBe("saas");
    const member = await db.auth.query<{ id: string; user_id: string }>(
      `SELECT id, user_id
         FROM public.auth_workspace_memberships
        WHERE workspace_id = $1::uuid AND user_id = $2 AND state = 'active' AND role = 'owner'`,
      [workspaceId, owner.userId],
    );
    const actor: Actor = {
      workspaceId,
      membershipId: member.rows[0]!.id,
      userId: member.rows[0]!.user_id,
    };
    const workspaceCeiling = 1024 * 1024 * 1024;
    await configureBudget(db, owner.workspaceId, TEN_MIB);
    const jobId = randomUUID();
    await prepareUpload(db, actor, jobId);
    const reserved = await reserveUpTo(db, actor, jobId, "upload", ONE_MIB);
    expect(reserved.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(reserved.reserved_bytes).toBe(String(ONE_MIB));
    expect(await jobCap(db, jobId)).toEqual({
      quota_reservation_id: reserved.id,
      temporary_byte_cap: String(ONE_MIB),
    });

    const secondJob = randomUUID();
    await prepareUpload(db, actor, secondJob);
    const requested = workspaceCeiling + 1;
    const bounded = await reserveUpTo(
      db,
      actor,
      secondJob,
      "upload",
      requested,
    );
    const sharedRemaining = TEN_MIB - ONE_MIB;
    expect(requested).toBeGreaterThan(workspaceCeiling);
    expect(bounded.reserved_bytes).toBe(
      String(Math.min(workspaceCeiling, sharedRemaining)),
    );
    expect(bounded.id).not.toBe(reserved.id);
    expect(await jobCap(db, secondJob)).toEqual({
      quota_reservation_id: bounded.id,
      temporary_byte_cap: bounded.reserved_bytes,
    });
  });
}, 120_000);

test("bind and commit stay inside the cap and terminal states keep the hold", async () => {
  await useDatabase(async (db) => {
    const actor = (await db.member("owner")).actor;
    await configureBudget(db, actor.workspaceId, TEN_MIB);
    const jobId = randomUUID();
    await prepareUpload(db, actor, jobId);
    const reserved = await reserveUpTo(db, actor, jobId, "upload", ONE_MIB);
    const hash = hex64(`archive:${jobId}`);
    const otherHash = hex64(`other:${jobId}`);

    const bind = async (value: string) =>
      withTenant(db.pool, actor.workspaceId, async (tx) => {
        await lockWorkspace(tx, actor.workspaceId);
        await tx.query(
          "SELECT public.portability_selfhost_quota_bind($1::uuid, $2::uuid, $3::text)",
          [jobId, reserved.id, value],
        );
      });
    await bind(hash);
    await bind(hash);
    await expect(bind(otherHash)).rejects.toMatchObject({ code: "23505" });

    const commit = async (bytes: number) =>
      withTenant(db.pool, actor.workspaceId, async (tx) => {
        await lockWorkspace(tx, actor.workspaceId);
        await tx.query(
          "SELECT public.portability_selfhost_quota_commit($1::uuid, $2::uuid, $3::bigint)",
          [jobId, reserved.id, bytes],
        );
      });
    await expect(commit(ONE_MIB + 1)).rejects.toMatchObject({ code: "22023" });
    await commit(ONE_MIB);
    await commit(ONE_MIB);
    expect(await jobCap(db, jobId)).toEqual({
      quota_reservation_id: reserved.id,
      temporary_byte_cap: String(ONE_MIB),
    });
    expect(await heldBytes(db)).toBe(String(ONE_MIB));

    await db.root.query(
      "UPDATE public.portability_jobs SET state = 'completed', phase = 'done', finished_at = now() WHERE id = $1::uuid",
      [jobId],
    );
    expect(await heldBytes(db)).toBe(String(ONE_MIB));
    await db.root.query(
      "UPDATE public.portability_jobs SET state = 'failed', phase = 'cleanup' WHERE id = $1::uuid",
      [jobId],
    );
    expect(await heldBytes(db)).toBe(String(ONE_MIB));

    const objectId = randomUUID();
    const objectKey = `portability-spool/${jobId}/${objectId}`;
    await db.root.query(
      `INSERT INTO public.portability_objects (
         object_id, job_id, workspace_id, object_key, kind, state, bytes
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, 'upload', 'registered', 0)`,
      [objectId, jobId, actor.workspaceId, objectKey],
    );
    await db.root.query(
      `INSERT INTO public.portability_writers (
         id, job_id, workspace_id, object_key, object_kind, admitted_fence, state, origin_id, storage_kind
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text, 'upload', 0, 'unknown', $5::uuid, 'local'
       )`,
      [randomUUID(), jobId, actor.workspaceId, objectKey, randomUUID()],
    );
    await expect(
      withTenant(db.pool, actor.workspaceId, async (tx) => {
        await lockWorkspace(tx, actor.workspaceId);
        await tx.query(
          "SELECT public.portability_selfhost_quota_release($1::uuid, $2::uuid)",
          [jobId, reserved.id],
        );
      }),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await heldBytes(db)).toBe(String(ONE_MIB));
  });
}, 120_000);

test("only the job role changes the budget and existing caps keep counting", async () => {
  await useDatabase(async (db) => {
    const older = (await db.member("owner")).actor;
    const requester = (await db.member("owner")).actor;
    await expect(
      db.pool.query(
        "SELECT public.portability_configure_temp_budget($1::bigint)",
        [TEN_MIB],
      ),
    ).rejects.toMatchObject({
      code: "42501",
    });
    await expect(
      db.auth.query(
        "SELECT public.portability_configure_temp_budget($1::bigint)",
        [TEN_MIB],
      ),
    ).rejects.toMatchObject({
      code: "42501",
    });

    await configureBudget(db, requester.workspaceId, TEN_MIB);
    const olderJob = await insertOlderCap(db, older, EIGHT_MIB);
    const jobId = randomUUID();
    await prepareUpload(db, requester, jobId);
    const reserved = await reserveUpTo(
      db,
      requester,
      jobId,
      "upload",
      EIGHT_MIB,
    );
    expect(reserved.reserved_bytes).toBe(String(TWO_MIB));
    expect(await heldBytes(db)).toBe(String(TEN_MIB));

    await configureBudget(db, requester.workspaceId, 1);
    expect(await jobCap(db, olderJob)).toMatchObject({
      temporary_byte_cap: String(EIGHT_MIB),
    });
    expect(await jobCap(db, jobId)).toEqual({
      quota_reservation_id: reserved.id,
      temporary_byte_cap: String(TWO_MIB),
    });

    const blockedJob = randomUUID();
    await prepareUpload(db, requester, blockedJob);
    await expect(
      reserveUpTo(db, requester, blockedJob, "upload", 1),
    ).rejects.toMatchObject({
      code: "P0001",
      message: expect.stringMatching(/insufficient_capacity/),
    });
    expect(await jobCap(db, blockedJob)).toEqual({
      quota_reservation_id: null,
      temporary_byte_cap: null,
    });
    expect(await heldBytes(db)).toBe(String(TEN_MIB));
    await expect(
      db.pool.query(
        "SELECT public.portability_configure_temp_budget($1::bigint)",
        [TEN_MIB],
      ),
    ).rejects.toMatchObject({
      code: "42501",
    });
    expect(await heldBytes(db)).toBe(String(TEN_MIB));
  });
}, 120_000);

test("two workspaces concurrently split a 10MiB budget into 8MiB and 2MiB", async () => {
  await useDatabase(async (db) => {
    const first = (await db.member("owner")).actor;
    const second = (await db.member("owner")).actor;
    const firstJob = randomUUID();
    const secondJob = randomUUID();
    await prepareUpload(db, first, firstJob);
    await prepareUpload(db, second, secondJob);
    await configureBudget(db, first.workspaceId, TEN_MIB);

    const [left, right] = await Promise.all([
      reserveUpTo(db, first, firstJob, "upload", EIGHT_MIB),
      reserveUpTo(db, second, secondJob, "upload", EIGHT_MIB),
    ]);
    expect([left.reserved_bytes, right.reserved_bytes].sort()).toEqual([
      String(TWO_MIB),
      String(EIGHT_MIB),
    ]);
    expect(left.id).not.toBe(right.id);
    expect(await jobCap(db, firstJob)).toEqual({
      quota_reservation_id: left.id,
      temporary_byte_cap: left.reserved_bytes,
    });
    expect(await jobCap(db, secondJob)).toEqual({
      quota_reservation_id: right.id,
      temporary_byte_cap: right.reserved_bytes,
    });
    expect(await heldBytes(db)).toBe(String(TEN_MIB));
  });
}, 120_000);
