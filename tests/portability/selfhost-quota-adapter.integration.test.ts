import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Pool } from "pg";
import { expect, test } from "vitest";
import { SelfhostProtocolQuota } from "../../packages/adapters/src/portability/selfhost-protocol-quota.js";
import {
  withTenant,
  type TenantTx,
} from "../../packages/db/src/tenant-transaction.js";
import { PortabilityUploadStore } from "../../packages/adapters/src/portability/upload-store.js";
import { DomainError } from "../../packages/contracts/src/common.js";
import { attachmentDatabase } from "./helpers/database.js";
import type { UploadAdmission } from "../../packages/domain/src/portability/upload-service.js";
import {
  applyFragments,
  scopedRootQuery,
} from "./helpers/export-provenance-fixture.js";

const HASHING_KEY = "quota-adapter-test-key";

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

type UploadRow = {
  temporary_byte_cap: string | null;
  quota_reservation_id: string | null;
  quota_state: string | null;
  actual_bytes: string | null;
  object_id: string | null;
  object_state: string | null;
  writer_id: string | null;
  writer_state: string | null;
};

function digest(label: string): string {
  return createHash("sha256").update(label).digest("hex");
}

function uploadDimensions(temporaryBytes: string) {
  return {
    kind: "upload" as const,
    sites: 0,
    invitations: 0,
    temporaryBytes,
    materializedBytes: "0",
  };
}

function importDimensions() {
  return {
    kind: "import" as const,
    sites: 1,
    invitations: 2,
    temporaryBytes: "0",
    materializedBytes: "1048576",
    knowledgeSources: 3,
    knowledgeChunks: 4,
    dialogsByUtcMonth: [
      { month: "2026-09", count: 1 },
      { month: "2026-10", count: 2 },
    ],
  };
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

async function lockWorkspace(tx: TenantTx, workspaceId: string): Promise<void> {
  await tx.query(
    "SELECT id FROM public.workspaces WHERE id = $1::uuid FOR UPDATE",
    [workspaceId],
  );
}

async function requestImport(db: Disposable, actor: Actor): Promise<string> {
  return withTenant(db.pool, actor.workspaceId, async (tx) => {
    await lockWorkspace(tx, actor.workspaceId);
    const created = await tx.query<{ id: string }>(
      `SELECT public.portability_request_job(
         $1::text, $2::text, $3::text, $4::uuid, $5::uuid, $6::text, $7::uuid[]
       ) AS id`,
      [
        "import",
        digest(`import-request:${randomUUID()}`),
        digest(`import-requester:${actor.userId}`),
        randomUUID(),
        actor.membershipId,
        actor.userId,
        [],
      ],
    );
    return created.rows[0]!.id;
  });
}

async function uploadRow(
  db: Disposable,
  jobId: string,
): Promise<UploadRow | undefined> {
  const result = await db.root.query<UploadRow>(
    `SELECT j.temporary_byte_cap::text AS temporary_byte_cap,
            j.quota_reservation_id::text AS quota_reservation_id,
            j.protocol_quota->>'state' AS quota_state,
            j.protocol_quota->>'actualBytes' AS actual_bytes,
            o.object_id::text AS object_id,
            o.state AS object_state,
            w.id::text AS writer_id,
            w.state AS writer_state
       FROM public.portability_jobs j
       LEFT JOIN public.portability_objects o ON o.job_id = j.id
       LEFT JOIN public.portability_writers w ON w.job_id = j.id
      WHERE j.id = $1::uuid`,
    [jobId],
  );
  return result.rows[0]!;
}

async function rowCounts(
  db: Disposable,
  jobId: string,
): Promise<{ jobs: number; objects: number; writers: number }> {
  const result = await db.root.query<{
    jobs: number;
    objects: number;
    writers: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM public.portability_jobs WHERE id = $1::uuid) AS jobs,
       (SELECT count(*)::int FROM public.portability_objects WHERE job_id = $1::uuid) AS objects,
       (SELECT count(*)::int FROM public.portability_writers WHERE job_id = $1::uuid) AS writers`,
    [jobId],
  );
  return result.rows[0]!;
}

function store(
  db: Disposable,
  quota: SelfhostProtocolQuota,
): PortabilityUploadStore {
  return new PortabilityUploadStore(db.pool, db.jobs, quota, {
    hashingKey: HASHING_KEY,
  });
}

test("ready upload keeps actual bytes and original retry cap; other workspace can reserve only the remainder", async () => {
  await useDatabase(async (db) => {
    const actor = (await db.member("owner")).actor;
    const quota = new SelfhostProtocolQuota();
    const uploads = store(db, quota);
    await configureBudget(db, actor.workspaceId, 1024);
    const openPreview = await withTenant(
      db.pool,
      actor.workspaceId,
      async (tx) => {
        await lockWorkspace(tx, actor.workspaceId);
        return quota.preview(tx, uploadDimensions("1024"));
      },
    );
    expect(openPreview).toEqual({ allowed: true, violations: [] });

    const jobId = randomUUID();
    const admission = await uploads.begin({
      jobId,
      writerId: randomUUID(),
      objectId: randomUUID(),
      originId: randomUUID(),
      workspaceId: actor.workspaceId,
      membershipId: actor.membershipId,
      userId: actor.userId,
      maximumBytes: 2048n,
    });
    expect(admission.maximumBytes).toBe(1024n);
    expect(admission.jobId).toBe(jobId);
    const replay = await withTenant(db.pool, actor.workspaceId, async (tx) => {
      await lockWorkspace(tx, actor.workspaceId);
      return quota.reserveTemporaryUpTo(tx, {
        jobId,
        kind: "upload",
        archiveHash: null,
        maximumBytes: "2048",
      });
    });
    expect(replay).toEqual({
      id: admission.reservationId,
      reservedBytes: "1024",
    });
    const admitted = await uploadRow(db, jobId);
    expect(admitted).toMatchObject({
      temporary_byte_cap: "1024",
      quota_reservation_id: admission.reservationId,
      quota_state: "reserved",
      object_id: admission.objectId,
      writer_id: admission.writerId,
    });

    const blockedPreview = await withTenant(
      db.pool,
      actor.workspaceId,
      async (tx) => {
        await lockWorkspace(tx, actor.workspaceId);
        return quota.preview(tx, uploadDimensions("1024"));
      },
    );
    expect(blockedPreview).toEqual({
      allowed: false,
      violations: ["TEMPORARY_CAPACITY"],
    });

    await uploads.finishLocalWriter(admission);
    const sha256 = digest(`published:${jobId}`);
    await uploads.publish(admission, { sha256, bytes: 100n });
    expect(await uploadRow(db, jobId)).toMatchObject({
      temporary_byte_cap: "100",
      quota_reservation_id: admission.reservationId,
      quota_state: "committed",
      actual_bytes: "100",
      object_id: admission.objectId,
      object_state: "ready",
      writer_id: admission.writerId,
      writer_state: "settled",
    });

    const releaseError = await releaseRefusal(
      db,
      quota,
      actor.workspaceId,
      admission,
    );
    expect(releaseError).toBeInstanceOf(DomainError);
    expect(releaseError).toMatchObject({
      status: 403,
      code: "PORTABILITY_FORBIDDEN",
    });
    expect(releaseError.details).toBeUndefined();
    expect((await uploadRow(db, jobId))?.temporary_byte_cap).toBe("100");

    const other = (await db.member("owner")).actor;
    const stableReplay = await withTenant(
      db.pool,
      actor.workspaceId,
      async (tx) => {
        await lockWorkspace(tx, actor.workspaceId);
        return quota.reserveTemporaryUpTo(tx, {
          jobId,
          kind: "upload",
          archiveHash: null,
          maximumBytes: "2048",
        });
      },
    );
    expect(stableReplay).toEqual({
      id: admission.reservationId,
      reservedBytes: "1024",
    });
    const remainder = await uploads.begin({
      jobId: randomUUID(),
      writerId: randomUUID(),
      objectId: randomUUID(),
      originId: randomUUID(),
      workspaceId: other.workspaceId,
      membershipId: other.membershipId,
      userId: other.userId,
      maximumBytes: 2048n,
    });
    expect(remainder.maximumBytes).toBe(924n);
    expect((await uploadRow(db, remainder.jobId))?.temporary_byte_cap).toBe(
      "924",
    );
    const otherJobId = randomUUID();
    const capacity = await uploads
      .begin({
        jobId: otherJobId,
        writerId: randomUUID(),
        objectId: randomUUID(),
        originId: randomUUID(),
        workspaceId: other.workspaceId,
        membershipId: other.membershipId,
        userId: other.userId,
        maximumBytes: 2048n,
      })
      .then(
        () => {
          throw new Error("second begin was admitted");
        },
        (error: unknown) => error,
      );
    expect(capacity).toBeInstanceOf(DomainError);
    expect(capacity).toMatchObject({
      status: 429,
      code: "PORTABILITY_CAPACITY",
    });
    expect((capacity as DomainError).details).toBeUndefined();
    expect(await rowCounts(db, otherJobId)).toEqual({
      jobs: 0,
      objects: 0,
      writers: 0,
    });
    expect((await uploadRow(db, jobId))?.temporary_byte_cap).toBe("100");
  });
}, 120_000);

test("a saas begin grants the shared budget and one upload admission", async () => {
  await useDatabase(async (db) => {
    const owner = (await db.member("owner")).actor;
    await db.root.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [
      owner.userId,
    ]);
    const created = await db.auth.query<{ id: string }>(
      "SELECT create_workspace($1, $2, 'saas') AS id",
      [owner.userId, "Quota adapter SaaS"],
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
    await configureBudget(db, workspaceId, 1024);
    const uploads = store(db, new SelfhostProtocolQuota());
    const jobId = randomUUID();
    const input = {
      jobId,
      writerId: randomUUID(),
      objectId: randomUUID(),
      originId: randomUUID(),
      workspaceId,
      membershipId: member.rows[0]!.id,
      userId: member.rows[0]!.user_id,
      maximumBytes: 2048n,
    };
    const admitted = await uploads.begin(input);
    expect(admitted).toMatchObject({
      jobId,
      writerId: input.writerId,
      objectId: input.objectId,
      maximumBytes: 1024n,
    });
    expect(await rowCounts(db, jobId)).toEqual({
      jobs: 1,
      objects: 1,
      writers: 1,
    });
    expect((await uploadRow(db, jobId))?.temporary_byte_cap).toBe("1024");
    const requested = await db.root.query<{ requested: string | null }>(
      `SELECT protocol_quota->>'requestedMaximum' AS requested
         FROM public.portability_jobs WHERE id = $1::uuid`,
      [jobId],
    );
    expect(requested.rows[0]?.requested).toBe("2048");
    const replay = await uploads.begin(input);
    expect(replay).toEqual(admitted);
    expect((await uploadRow(db, jobId))?.temporary_byte_cap).toBe("1024");
    expect(await rowCounts(db, jobId)).toEqual({
      jobs: 1,
      objects: 1,
      writers: 1,
    });
    const requestedAgain = await db.root.query<{ requested: string | null }>(
      `SELECT protocol_quota->>'requestedMaximum' AS requested
         FROM public.portability_jobs WHERE id = $1::uuid`,
      [jobId],
    );
    expect(requestedAgain.rows[0]?.requested).toBe("2048");
  });
}, 120_000);

test("one importing transaction reserves, binds, and commits the same import id", async () => {
  await useDatabase(async (db) => {
    const actor = (await db.member("owner")).actor;
    const quota = new SelfhostProtocolQuota();
    await configureBudget(db, actor.workspaceId, 1048576);
    const jobId = await requestImport(db, actor);
    const dimensions = importDimensions();
    const archiveHash = digest(`import:${jobId}`);
    await scopedRootQuery(
      db.root,
      actor.workspaceId,
      "UPDATE public.workspaces SET lifecycle = $2::text WHERE id = $1::uuid",
      [actor.workspaceId, "importing"],
    );

    const first = await withTenant(db.pool, actor.workspaceId, async (tx) => {
      await lockWorkspace(tx, actor.workspaceId);
      const preview = await quota.preview(tx, dimensions);
      const reserved = await quota.reserve(tx, {
        ...dimensions,
        jobId,
        archiveHash,
      });
      await quota.bindArchive(tx, {
        reservationId: reserved.id,
        jobId,
        archiveHash,
      });
      await quota.commit(tx, {
        reservationId: reserved.id,
        jobId,
        actualBytes: "100",
      });
      return { preview, id: reserved.id };
    });
    expect(first.preview).toEqual({ allowed: true, violations: [] });

    const replay = await withTenant(db.pool, actor.workspaceId, async (tx) => {
      await lockWorkspace(tx, actor.workspaceId);
      return quota.reserve(tx, { ...dimensions, jobId, archiveHash });
    });
    expect(replay).toEqual({ id: first.id });
    const held = await db.root.query<{
      quota_reservation_id: string | null;
      temporary_byte_cap: string | null;
      quota_state: string | null;
      actual_bytes: string | null;
      materialized: string | null;
    }>(
      `SELECT quota_reservation_id::text AS quota_reservation_id,
              temporary_byte_cap::text AS temporary_byte_cap,
              protocol_quota->>'state' AS quota_state,
              protocol_quota->>'actualBytes' AS actual_bytes,
              protocol_quota #>> '{dimensions,materializedBytes}' AS materialized
         FROM public.portability_jobs
        WHERE id = $1::uuid`,
      [jobId],
    );
    expect(held.rows[0]!).toEqual({
      quota_reservation_id: first.id,
      // Quota commit alone is not a verified physical ownership transfer.
      temporary_byte_cap: "1048576",
      quota_state: "committed",
      actual_bytes: "100",
      materialized: "1048576",
    });
  });
}, 120_000);

test("a thrown reserve rolls the import hold back and a later reserve can commit", async () => {
  await useDatabase(async (db) => {
    const actor = (await db.member("owner")).actor;
    const quota = new SelfhostProtocolQuota();
    await configureBudget(db, actor.workspaceId, 1048576);
    const jobId = await requestImport(db, actor);
    const dimensions = importDimensions();
    const archiveHash = digest(`rollback:${jobId}`);
    const boom = new Error("rollback-after-reserve");
    await expect(
      withTenant(db.pool, actor.workspaceId, async (tx) => {
        await lockWorkspace(tx, actor.workspaceId);
        await quota.reserve(tx, { ...dimensions, jobId, archiveHash });
        throw boom;
      }),
    ).rejects.toBe(boom);
    const absent = await db.root.query<{
      quota_reservation_id: string | null;
      temporary_byte_cap: string | null;
      protocol_quota: unknown;
    }>(
      `SELECT quota_reservation_id::text AS quota_reservation_id,
              temporary_byte_cap::text AS temporary_byte_cap,
              protocol_quota
         FROM public.portability_jobs
        WHERE id = $1::uuid`,
      [jobId],
    );
    expect(absent.rows[0]!).toEqual({
      quota_reservation_id: null,
      temporary_byte_cap: null,
      protocol_quota: null,
    });

    const reserved = await withTenant(
      db.pool,
      actor.workspaceId,
      async (tx) => {
        await lockWorkspace(tx, actor.workspaceId);
        const row = await quota.reserve(tx, {
          ...dimensions,
          jobId,
          archiveHash,
        });
        await quota.bindArchive(tx, {
          reservationId: row.id,
          jobId,
          archiveHash,
        });
        await quota.commit(tx, {
          reservationId: row.id,
          jobId,
          actualBytes: "1048576",
        });
        return row;
      },
    );
    const again = await withTenant(db.pool, actor.workspaceId, async (tx) => {
      await lockWorkspace(tx, actor.workspaceId);
      return quota.reserve(tx, { ...dimensions, jobId, archiveHash });
    });
    expect(again).toEqual(reserved);
    expect(reserved.id).toMatch(/^[0-9a-f-]{36}$/);
  });
}, 120_000);

async function releaseRefusal(
  db: Disposable,
  quota: SelfhostProtocolQuota,
  workspaceId: string,
  admission: UploadAdmission,
): Promise<DomainError> {
  try {
    await withTenant(db.pool, workspaceId, async (tx) => {
      await lockWorkspace(tx, workspaceId);
      await quota.release(tx, {
        reservationId: admission.reservationId,
        jobId: admission.jobId,
      });
    });
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("release admitted a published object");
}
