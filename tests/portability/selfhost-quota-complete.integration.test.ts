import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import type { Pool } from "pg";
import {
  withTenant,
  type TenantTx,
} from "../../packages/db/src/tenant-transaction.js";
import { attachmentDatabase } from "./helpers/database.js";
import {
  applyFragments,
  scopedRootQuery,
} from "./helpers/export-provenance-fixture.js";

/**
 * Exercises the current self-host technical storage budget. Import staging
 * consumes capacity separately from its uploaded ZIP. Import bind/commit may
 * run while importing; upload/export stay refused. Fixture-seeded metadata is
 * not an admission proof; actual reserve cases call the production capability.
 */

const TEN_MIB = 10 * 1024 * 1024;
const EIGHT_MIB = 8 * 1024 * 1024;
const ONE_MIB = 1024 * 1024;
const MAX_TEMP = "10804527104";
const MAX_MATERIALIZED = "10737418240";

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

type UploadExportDimensions = {
  kind: "upload" | "export";
  sites: number;
  invitations: number;
  temporaryBytes: string;
  materializedBytes: string;
};

type ImportDimensions = {
  kind: "import";
  sites: number;
  invitations: number;
  temporaryBytes: string;
  materializedBytes: string;
  knowledgeSources: number;
  knowledgeChunks: number;
  dialogsByUtcMonth: { month: string; count: number }[];
};

function hex64(label: string): string {
  return createHash("sha256").update(label).digest("hex");
}

function uploadDimensions(temporaryBytes: string): UploadExportDimensions {
  return {
    kind: "upload",
    sites: 0,
    invitations: 0,
    temporaryBytes,
    materializedBytes: "0",
  };
}

function importDimensions(materializedBytes: string): ImportDimensions {
  return {
    kind: "import",
    sites: 0,
    invitations: 0,
    temporaryBytes: "0",
    materializedBytes,
    knowledgeSources: 2,
    knowledgeChunks: 3,
    dialogsByUtcMonth: [{ month: "2026-10", count: 4 }],
  };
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

async function requestJob(
  db: Disposable,
  actor: Actor,
  kind: "export" | "import",
): Promise<string> {
  return withTenant(db.pool, actor.workspaceId, async (tx) => {
    await lockWorkspace(tx, actor.workspaceId);
    const created = await tx.query<{ id: string }>(
      `SELECT public.portability_request_job(
         $1::text, $2::text, $3::text, $4::uuid, $5::uuid, $6::text, $7::uuid[]
       ) AS id`,
      [
        kind,
        hex64(`${kind}-request:${randomUUID()}`),
        hex64(`${kind}-requester:${actor.userId}`),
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

async function reserveExact(
  db: Disposable,
  actor: Actor,
  jobId: string,
  dimensions: UploadExportDimensions | ImportDimensions,
  archiveHash: string | null,
): Promise<string> {
  return withTenant(db.pool, actor.workspaceId, async (tx) => {
    await lockWorkspace(tx, actor.workspaceId);
    const reserved = await tx.query<{ id: string }>(
      "SELECT public.portability_selfhost_quota_reserve($1::uuid, $2::jsonb, $3::text) AS id",
      [jobId, JSON.stringify(dimensions), archiveHash],
    );
    return reserved.rows[0]!.id;
  });
}

async function preview(
  db: Disposable,
  actor: Actor,
  dimensions: unknown,
): Promise<{ allowed: boolean; violations: string[] }> {
  return withTenant(db.pool, actor.workspaceId, async (tx) => {
    await lockWorkspace(tx, actor.workspaceId);
    const row = await tx.query<{
      preview: { allowed: boolean; violations: string[] };
    }>(
      "SELECT public.portability_selfhost_quota_preview($1::jsonb) AS preview",
      [JSON.stringify(dimensions)],
    );
    return row.rows[0]!.preview;
  });
}

async function setLifecycle(
  db: Disposable,
  workspaceId: string,
  lifecycle: string,
): Promise<void> {
  await scopedRootQuery(
    db.root,
    workspaceId,
    "UPDATE public.workspaces SET lifecycle = $2::text WHERE id = $1::uuid",
    [workspaceId, lifecycle],
  );
}

async function jobHold(
  db: Disposable,
  jobId: string,
): Promise<{
  quota_reservation_id: string | null;
  temporary_byte_cap: string | null;
  state: string | null;
  materialized: string | null;
}> {
  const row = await db.root.query<{
    quota_reservation_id: string | null;
    temporary_byte_cap: string | null;
    state: string | null;
    materialized: string | null;
  }>(
    `SELECT quota_reservation_id,
            temporary_byte_cap::text AS temporary_byte_cap,
            protocol_quota->>'state' AS state,
            protocol_quota #>> '{dimensions,materializedBytes}' AS materialized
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

async function bind(
  db: Disposable,
  actor: Actor,
  jobId: string,
  reservationId: string,
  hash: string,
): Promise<void> {
  await withTenant(db.pool, actor.workspaceId, async (tx) => {
    await lockWorkspace(tx, actor.workspaceId);
    await tx.query(
      "SELECT public.portability_selfhost_quota_bind($1::uuid, $2::uuid, $3::text)",
      [jobId, reservationId, hash],
    );
  });
}

async function commit(
  db: Disposable,
  actor: Actor,
  jobId: string,
  reservationId: string,
  bytes: number,
): Promise<void> {
  await withTenant(db.pool, actor.workspaceId, async (tx) => {
    await lockWorkspace(tx, actor.workspaceId);
    await tx.query(
      "SELECT public.portability_selfhost_quota_commit($1::uuid, $2::uuid, $3::bigint)",
      [jobId, reservationId, bytes],
    );
  });
}

async function expectDeniedPreview(
  db: Disposable,
  actor: Actor,
  dimensions: unknown,
): Promise<void> {
  try {
    const result = await preview(db, actor, dimensions);
    expect(result.allowed).toBe(false);
  } catch (error) {
    expect(error).toMatchObject({ code: "42501" });
  }
}

/**
 * Fixture-only import protocol row. request_job created the job while the
 * workspace was active. This update is not portability_selfhost_quota_reserve
 * and it does not admit an upload.
 */
async function seedImportProtocol(
  db: Disposable,
  actor: Actor,
  jobId: string,
  materializedBytes: string,
): Promise<string> {
  const reservationId = randomUUID();
  const dimensions = importDimensions(materializedBytes);
  await scopedRootQuery(
    db.root,
    actor.workspaceId,
    `UPDATE public.portability_jobs
        SET quota_reservation_id = $2::uuid,
            temporary_byte_cap = NULL,
            protocol_quota = $3::jsonb
      WHERE id = $1::uuid
        AND workspace_id = $4::uuid
        AND kind = 'import'
        AND protocol_quota IS NULL`,
    [
      jobId,
      reservationId,
      JSON.stringify({
        reservationId,
        kind: "import",
        state: "reserved",
        selectedCap: "0",
        dimensions,
      }),
      actor.workspaceId,
    ],
  );
  return reservationId;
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

test("malformed quota dimensions are rejected with 22023", async () => {
  await useDatabase(async (db) => {
    const actor = (await db.member("owner")).actor;
    await configureBudget(db, actor.workspaceId, TEN_MIB);
    const jobId = randomUUID();
    await prepareUpload(db, actor, jobId);
    const samples: unknown[] = [
      { ...uploadDimensions("1"), kind: "validate" },
      { ...importDimensions("1"), dialogsByUtcMonth: [null] },
      {
        ...importDimensions("1"),
        dialogsByUtcMonth: [{ month: "2026-10", count: "garbage" }],
      },
      {
        ...importDimensions("1"),
        dialogsByUtcMonth: [{ month: "2026-10", count: 1, extra: true }],
      },
      {
        ...importDimensions("1"),
        dialogsByUtcMonth: [
          { month: "2026-10", count: 1 },
          { month: "2026-09", count: 1 },
        ],
      },
      { ...uploadDimensions("1"), sites: -1 },
      { ...importDimensions("1"), sites: Number.MAX_SAFE_INTEGER + 1 },
      { ...importDimensions("1"), invitations: 1.5 },
      uploadDimensions("1.5"),
      uploadDimensions("Infinity"),
      uploadDimensions("01"),
      { ...uploadDimensions("1"), license: "saas" },
      { ...uploadDimensions("1"), temporaryBytes: MAX_TEMP + "0" },
      {
        ...importDimensions("1"),
        dialogsByUtcMonth: [
          { month: "2026-10", count: 1 },
          { month: "2026-10", count: 2 },
        ],
      },
    ];
    for (const dimensions of samples) {
      await expect(preview(db, actor, dimensions)).rejects.toMatchObject({
        code: "22023",
      });
      await expect(
        reserveExact(
          db,
          actor,
          jobId,
          dimensions as UploadExportDimensions,
          null,
        ),
      ).rejects.toMatchObject({
        code: "22023",
      });
    }
    expect(await jobHold(db, jobId)).toMatchObject({
      quota_reservation_id: null,
      temporary_byte_cap: null,
    });
    expect(await heldBytes(db)).toBe("0");
  });
}, 120_000);

test("preview allows self-host technical limits and free SaaS caps", async () => {
  await useDatabase(async (db) => {
    const actor = (await db.member("owner")).actor;
    await configureBudget(db, actor.workspaceId, Number(MAX_TEMP));
    const upload = await preview(db, actor, uploadDimensions(MAX_TEMP));
    expect(upload).toEqual({ allowed: true, violations: [] });
    const imported = await preview(db, actor, {
      ...importDimensions(MAX_MATERIALIZED),
      sites: 1_000_000,
      invitations: 1_000_000,
      knowledgeSources: 1_000_000,
      knowledgeChunks: 1_000_000,
      dialogsByUtcMonth: [{ month: "2026-10", count: 1_000_000 }],
    });
    expect(imported).toEqual({ allowed: true, violations: [] });

    await setLifecycle(db, actor.workspaceId, "importing");
    const importing = await preview(db, actor, importDimensions("1"));
    expect(importing).toEqual({ allowed: true, violations: [] });
    await expectDeniedPreview(db, actor, uploadDimensions("1"));

    await setLifecycle(db, actor.workspaceId, "deleting");
    await expectDeniedPreview(db, actor, importDimensions("1"));
    await setLifecycle(db, actor.workspaceId, "deleted");
    await expectDeniedPreview(db, actor, importDimensions("1"));

    await db.root.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [
      actor.userId,
    ]);
    const saas = await db.auth.query<{ id: string }>(
      "SELECT create_workspace($1, $2, 'saas') AS id",
      [actor.userId, "Quota complete SaaS"],
    );
    const saasId = saas.rows[0]!.id;
    const member = await db.auth.query<{ id: string; user_id: string }>(
      `SELECT id, user_id
         FROM public.auth_workspace_memberships
        WHERE workspace_id = $1::uuid AND user_id = $2 AND state = 'active' AND role = 'owner'`,
      [saasId, actor.userId],
    );
    const saasActor = {
      workspaceId: saasId,
      membershipId: member.rows[0]!.id,
      userId: member.rows[0]!.user_id,
    };
    expect(await preview(db, saasActor, uploadDimensions("1"))).toEqual({
      allowed: true,
      violations: [],
    });
    expect(
      await preview(db, saasActor, {
        ...importDimensions("1"),
        sites: 1,
        invitations: 1,
      }),
    ).toEqual({ allowed: true, violations: [] });
    const extraSite = await preview(db, saasActor, {
      ...importDimensions("1"),
      sites: 2,
    });
    expect(extraSite.allowed).toBe(false);
    expect(extraSite.violations).toContain("sites");
    const extraStaff = await preview(db, saasActor, {
      ...importDimensions("1"),
      invitations: 2,
    });
    expect(extraStaff.allowed).toBe(false);
    expect(extraStaff.violations).toContain("staff");
  });
}, 120_000);

test("exact reserve takes the full temporary bytes or refuses", async () => {
  await useDatabase(async (db) => {
    const first = (await db.member("owner")).actor;
    const second = (await db.member("owner")).actor;
    const third = (await db.member("owner")).actor;
    await configureBudget(db, first.workspaceId, TEN_MIB);
    const uploadJob = randomUUID();
    const otherJob = randomUUID();
    const blockedJob = randomUUID();
    await prepareUpload(db, first, uploadJob);
    await prepareUpload(db, second, otherJob);
    await prepareUpload(db, third, blockedJob);
    const dimensions = uploadDimensions(String(EIGHT_MIB));
    const [left, right] = await Promise.allSettled([
      reserveExact(
        db,
        first,
        uploadJob,
        dimensions,
        hex64(`race:${uploadJob}`),
      ),
      reserveExact(db, second, otherJob, dimensions, hex64(`race:${otherJob}`)),
    ]);
    const granted = [left, right].filter((item) => item.status === "fulfilled");
    const refused = [left, right].filter((item) => item.status === "rejected");
    expect(granted).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.reason).toMatchObject({ code: "P0001" });
    const winnerJob = left.status === "fulfilled" ? uploadJob : otherJob;
    const winnerActor = left.status === "fulfilled" ? first : second;
    const winnerHash = hex64(`race:${winnerJob}`);
    const reservedId = granted[0]!.value;
    expect(await jobHold(db, winnerJob)).toMatchObject({
      quota_reservation_id: reservedId,
      temporary_byte_cap: String(EIGHT_MIB),
      state: "reserved",
    });
    expect(
      await reserveExact(db, winnerActor, winnerJob, dimensions, winnerHash),
    ).toBe(reservedId);
    await expect(
      reserveExact(
        db,
        winnerActor,
        winnerJob,
        uploadDimensions(String(EIGHT_MIB + 1)),
        winnerHash,
      ),
    ).rejects.toMatchObject({ code: "23505" });
    await expect(
      reserveExact(
        db,
        winnerActor,
        winnerJob,
        dimensions,
        hex64(`changed:${winnerJob}`),
      ),
    ).rejects.toMatchObject({ code: "23505" });
    await expect(
      reserveExact(
        db,
        third,
        blockedJob,
        dimensions,
        hex64(`blocked:${blockedJob}`),
      ),
    ).rejects.toMatchObject({ code: "P0001" });
    expect(await jobHold(db, blockedJob)).toMatchObject({
      quota_reservation_id: null,
      temporary_byte_cap: null,
    });
    const loserJob = winnerJob === uploadJob ? otherJob : uploadJob;
    expect(await jobHold(db, loserJob)).toMatchObject({
      quota_reservation_id: null,
      temporary_byte_cap: null,
    });
    expect(await heldBytes(db)).toBe(String(EIGHT_MIB));
  });
}, 120_000);

test("import reserve holds staged files separately and enforces shared temporary capacity", async () => {
  await useDatabase(async (db) => {
    const actor = (await db.member("owner")).actor;
    await configureBudget(db, actor.workspaceId, TEN_MIB);
    const uploadJob = randomUUID();
    await prepareUpload(db, actor, uploadJob);
    await reserveUpTo(db, actor, uploadJob, "upload", EIGHT_MIB);
    const importJob = await requestJob(db, actor, "import");
    const dimensions = importDimensions(String(5 * ONE_MIB));
    const hash = hex64(`import:${importJob}`);

    await expect(
      reserveExact(db, actor, importJob, dimensions, hash),
    ).rejects.toMatchObject({
      code: "P0001",
      message: "insufficient_capacity",
    });
    expect(await jobHold(db, importJob)).toEqual({
      quota_reservation_id: null,
      temporary_byte_cap: null,
      state: null,
      materialized: null,
    });
    expect(await heldBytes(db)).toBe(String(EIGHT_MIB));

    await configureBudget(db, actor.workspaceId, 16 * ONE_MIB);
    const reservedId = await reserveExact(
      db,
      actor,
      importJob,
      dimensions,
      hash,
    );
    expect(await reserveExact(db, actor, importJob, dimensions, hash)).toBe(
      reservedId,
    );
    expect(await jobHold(db, importJob)).toEqual({
      quota_reservation_id: reservedId,
      temporary_byte_cap: String(5 * ONE_MIB),
      state: "reserved",
      materialized: String(5 * ONE_MIB),
    });
    expect(await heldBytes(db)).toBe(String(EIGHT_MIB + 5 * ONE_MIB));

    await expect(
      reserveExact(
        db,
        actor,
        importJob,
        importDimensions(String(ONE_MIB)),
        hash,
      ),
    ).rejects.toMatchObject({ code: "23505" });
    expect(await jobHold(db, uploadJob)).toMatchObject({
      temporary_byte_cap: String(EIGHT_MIB),
    });
    expect(await heldBytes(db)).toBe(String(EIGHT_MIB + 5 * ONE_MIB));
  });
}, 120_000);

test("import bind and commit run while importing, and upload and export stay refused", async () => {
  await useDatabase(async (db) => {
    const actor = (await db.member("owner")).actor;
    await configureBudget(db, actor.workspaceId, TEN_MIB);
    const uploadJob = randomUUID();
    await prepareUpload(db, actor, uploadJob);
    const uploadReservation = await reserveUpTo(
      db,
      actor,
      uploadJob,
      "upload",
      ONE_MIB,
    );
    const exportJob = await requestJob(db, actor, "export");
    const exportReservation = await reserveUpTo(
      db,
      actor,
      exportJob,
      "export",
      ONE_MIB,
    );
    const importJob = await requestJob(db, actor, "import");
    const importReservation = await seedImportProtocol(
      db,
      actor,
      importJob,
      String(ONE_MIB),
    );
    const importHash = hex64(`lifecycle:${importJob}`);
    expect(await heldBytes(db)).toBe(String(2 * ONE_MIB));

    await setLifecycle(db, actor.workspaceId, "importing");
    await expect(
      bind(
        db,
        actor,
        uploadJob,
        uploadReservation.id,
        hex64(`up:${uploadJob}`),
      ),
    ).rejects.toMatchObject({
      code: "42501",
    });
    await expect(
      commit(db, actor, uploadJob, uploadReservation.id, ONE_MIB),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      bind(
        db,
        actor,
        exportJob,
        exportReservation.id,
        hex64(`ex:${exportJob}`),
      ),
    ).rejects.toMatchObject({
      code: "42501",
    });
    await expect(
      commit(db, actor, exportJob, exportReservation.id, ONE_MIB),
    ).rejects.toMatchObject({ code: "42501" });

    await bind(db, actor, importJob, importReservation, importHash);
    await bind(db, actor, importJob, importReservation, importHash);
    await expect(
      commit(db, actor, importJob, importReservation, ONE_MIB + 1),
    ).rejects.toMatchObject({ code: "22023" });
    await commit(db, actor, importJob, importReservation, ONE_MIB);
    await commit(db, actor, importJob, importReservation, ONE_MIB);
    expect(await jobHold(db, importJob)).toMatchObject({
      quota_reservation_id: importReservation,
      temporary_byte_cap: null,
      state: "committed",
      materialized: String(ONE_MIB),
    });
    expect(await heldBytes(db)).toBe(String(2 * ONE_MIB));

    await setLifecycle(db, actor.workspaceId, "deleting");
    await expect(
      bind(db, actor, importJob, importReservation, importHash),
    ).rejects.toMatchObject({ code: "42501" });
    await setLifecycle(db, actor.workspaceId, "deleted");
    await expect(
      commit(db, actor, importJob, importReservation, ONE_MIB),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await heldBytes(db)).toBe(String(2 * ONE_MIB));
  });
}, 120_000);

test("committed up_to replays until verified cleanup releases the cap", async () => {
  await useDatabase(async (db) => {
    const actor = (await db.member("owner")).actor;
    await configureBudget(db, actor.workspaceId, TEN_MIB);
    const releasedJob = randomUUID();
    await prepareUpload(db, actor, releasedJob);
    const released = await reserveUpTo(
      db,
      actor,
      releasedJob,
      "upload",
      ONE_MIB,
    );
    const releasedHash = hex64(`release:${releasedJob}`);
    await bind(db, actor, releasedJob, released.id, releasedHash);
    await commit(db, actor, releasedJob, released.id, ONE_MIB);
    expect(await heldBytes(db)).toBe(String(ONE_MIB));
    await expect(
      withTenant(db.pool, actor.workspaceId, async (tx) => {
        await lockWorkspace(tx, actor.workspaceId);
        await tx.query(
          "SELECT public.portability_selfhost_quota_release($1::uuid, $2::uuid)",
          [releasedJob, released.id],
        );
      }),
    ).rejects.toMatchObject({ code: "42501" });

    await scopedRootQuery(
      db.root,
      actor.workspaceId,
      "UPDATE public.portability_jobs SET state = 'completed', phase = 'done', finished_at = now() WHERE id = $1::uuid",
      [releasedJob],
    );
    const release = async () =>
      withTenant(db.pool, actor.workspaceId, async (tx) => {
        await lockWorkspace(tx, actor.workspaceId);
        await tx.query(
          "SELECT public.portability_selfhost_quota_release($1::uuid, $2::uuid)",
          [releasedJob, released.id],
        );
      });
    await release();
    await release();
    expect(await jobHold(db, releasedJob)).toMatchObject({
      quota_reservation_id: released.id,
      temporary_byte_cap: null,
      state: "released",
    });
    expect(await heldBytes(db)).toBe("0");
    await expect(
      reserveUpTo(db, actor, releasedJob, "upload", ONE_MIB),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(42501|23505)$/) });
    expect(await heldBytes(db)).toBe("0");

    const replayJob = randomUUID();
    await prepareUpload(db, actor, replayJob);
    const replay = await reserveUpTo(db, actor, replayJob, "upload", ONE_MIB);
    await bind(db, actor, replayJob, replay.id, hex64(`replay:${replayJob}`));
    await commit(db, actor, replayJob, replay.id, ONE_MIB);
    const again = await reserveUpTo(db, actor, replayJob, "upload", ONE_MIB);
    expect(again).toEqual(replay);
    expect(await jobHold(db, replayJob)).toMatchObject({
      quota_reservation_id: replay.id,
      temporary_byte_cap: String(ONE_MIB),
      state: "committed",
    });
    expect(await heldBytes(db)).toBe(String(ONE_MIB));
  });
}, 120_000);

test("a cap without protocol metadata cannot admit an upload", async () => {
  await useDatabase(async (db) => {
    const actor = (await db.member("owner")).actor;
    await configureBudget(db, actor.workspaceId, TEN_MIB);
    const jobId = randomUUID();
    await prepareUpload(db, actor, jobId);
    const reservationId = randomUUID();
    await scopedRootQuery(
      db.root,
      actor.workspaceId,
      `UPDATE public.portability_jobs
          SET quota_reservation_id = $2::uuid,
              temporary_byte_cap = $3::bigint
        WHERE id = $1::uuid
          AND protocol_quota IS NULL`,
      [jobId, reservationId, ONE_MIB],
    );
    await expect(
      db.pool.query(
        "SELECT public.portability_quota_admitted($1::uuid, $2::uuid, $3::bigint)",
        [jobId, reservationId, ONE_MIB],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withTenant(db.pool, actor.workspaceId, async (tx) => {
        await lockWorkspace(tx, actor.workspaceId);
        await tx.query(
          `SELECT * FROM public.portability_admit_upload(
             $1::uuid, $2::uuid, $3::text, $4::uuid, $5::bigint, $6::uuid, $7::uuid, $8::uuid
           )`,
          [
            jobId,
            actor.membershipId,
            actor.userId,
            reservationId,
            ONE_MIB,
            randomUUID(),
            randomUUID(),
            randomUUID(),
          ],
        );
      }),
    ).rejects.toMatchObject({
      code: "42501",
      message: expect.stringMatching(/quota not admitted/),
    });
    const admitted = await db.root.query<{ state: string; writers: string }>(
      `SELECT j.state, (SELECT count(*)::text FROM public.portability_writers w WHERE w.job_id = j.id) AS writers
         FROM public.portability_jobs j WHERE j.id = $1::uuid`,
      [jobId],
    );
    expect(admitted.rows[0]!).toEqual({ state: "queued", writers: "0" });
  });
}, 120_000);

// No history-age licensing limit: all distinct Gregorian months fit finite metadata.
test("full Gregorian month measures survive exact reserve without truncation", async () => {
  await useDatabase(async (db) => {
    const actor = (await db.member("owner")).actor;
    const job = await requestJob(db, actor, "import");
    const months = Array.from({ length: 120_000 }, (_, index) => ({
      month: `${String(Math.floor(index / 12)).padStart(4, "0")}-${String((index % 12) + 1).padStart(2, "0")}`,
      count: Number.MAX_SAFE_INTEGER,
    }));
    const dimensions = { ...importDimensions("0"), dialogsByUtcMonth: months };
    const hash = hex64("full Gregorian history");
    const id = await reserveExact(db, actor, job, dimensions, hash);
    expect(await reserveExact(db, actor, job, dimensions, hash)).toBe(id);
    const saved = await db.root.query<{ dimensions: unknown; bytes: number }>(
      "SELECT protocol_quota->'dimensions' AS dimensions, octet_length(protocol_quota::text) AS bytes FROM portability_jobs WHERE id=$1",
      [job],
    );
    expect(saved.rows[0]!.dimensions).toEqual(dimensions);
    expect(saved.rows[0]!.bytes).toBeGreaterThan(8192);
    expect(saved.rows[0]!.bytes).toBeLessThanOrEqual(8_388_608);
  });
}, 120_000);
