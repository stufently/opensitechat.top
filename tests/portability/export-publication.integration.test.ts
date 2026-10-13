import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";
import { expect, test } from "vitest";
import { SelfhostProtocolQuota } from "../../packages/adapters/src/portability/selfhost-protocol-quota.js";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
import {
  enrollLocalTombstoneStore,
  LocalTombstoneStore,
} from "../../packages/adapters/src/privacy/tombstones.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";
import {
  withTenant,
  type TenantTx,
} from "../../packages/db/src/tenant-transaction.js";
import { PortabilityExportSnapshotStore } from "../../packages/adapters/src/portability/export-snapshot-store.js";
import { attachmentDatabase } from "./helpers/database.js";
import {
  EXPORT_ARCHIVE_BUDGET,
  type CaptureExportInput,
} from "../../packages/domain/src/portability/export-snapshot.js";
import { ENTITY_NAMES } from "../../packages/domain/src/portability/protocol/archive-types.js";
import {
  seedFullCatalog,
  type FullCatalog,
} from "./helpers/export-full-catalog-fixture.js";
import { scopedRootQuery } from "./helpers/export-provenance-fixture.js";

/**
 * Publication contract. db/export-publication.sql may be absent; a missing
 * function is SQLSTATE 42883 and these tests fail. 42501 is only a real denial.
 */

const ORIGIN = "00000000-0000-4000-8000-000000000001";
const LEDGER = "00000000-0000-4000-8000-000000000002";
const DIGEST = "22".repeat(32);
const REQUIRED_FROM = "2020-01-01T00:00:00.000Z";
const ARCHIVE_BYTES = 128;
const PROVENANCE_COLUMNS = [
  "archive_bytes",
  "archive_hash",
  "archive_object_id",
  "artifact_id",
  "required_from",
  "snapshot_at",
  "source_gate_id",
  "source_ledger_id",
  "source_origin_id",
  "through_cursor",
  "through_digest",
  "workspace_id",
];

type Actor = { membershipId: string; userId: string };

type Disposable = ReturnType<typeof attachmentDatabase>;

type Prepared = {
  db: Disposable;
  seeded: FullCatalog;
  quota: SelfhostProtocolQuota;
  actor: Actor;
  reservationId: string;
  fence: number;
  writerId: string;
  objectId: string;
  writerOrigin: string;
  archiveHash: string;
};

function archiveHash(label: string): string {
  return createHash("sha256").update(label).digest("hex");
}

function sqlState(error: unknown): string {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && current !== null && typeof current === "object";
    depth += 1
  ) {
    if (
      "code" in current &&
      typeof (current as { code: unknown }).code === "string"
    ) {
      const code = (current as { code: string }).code;
      if (/^[0-9A-Z]{5}$/.test(code)) return code;
    }
    current =
      "cause" in current ? (current as { cause: unknown }).cause : undefined;
  }
  return "";
}

async function expectSqlState(
  run: () => Promise<unknown>,
  code: string,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    expect(sqlState(error)).toBe(code);
    return;
  }
  throw new Error(`expected SQLSTATE ${code}`);
}

async function applyQuotaAndPublication(root: Pool): Promise<void> {
  const applied = await root.query(
    "SELECT 1 FROM schema_migrations WHERE version = '0044-portability.sql'",
  );
  if (applied.rowCount !== 1) throw new Error("PORTABILITY_MIGRATION_MISSING");
}

async function useFixture(
  run: (db: Disposable, seeded: FullCatalog) => Promise<void>,
): Promise<void> {
  const db = attachmentDatabase() as Disposable;
  try {
    await db.start();
    const seeded = await seedFullCatalog(db);
    await applyQuotaAndPublication(db.root);
    await run(db, seeded);
  } finally {
    await db.stop();
  }
}

async function requestWorkspaceBarrier(prepared: Prepared): Promise<void> {
  const { db, seeded, actor } = prepared;
  const directory = await mkdtemp("/var/tmp/osc-export-publication-privacy-");
  const journalDirectory = join(directory, "journal");
  const backupDirectory = join(directory, "journal-backup");
  await mkdir(journalDirectory, { mode: 0o700 });
  await mkdir(backupDirectory, { mode: 0o700 });
  let privacy: PrivacyService | undefined;
  try {
    await enrollLocalTombstoneStore({
      directory: journalDirectory,
      backupDirectory,
      originId: ORIGIN,
      retainedFrom: REQUIRED_FROM,
    });
    privacy = new PrivacyService(
      db.pool,
      new LocalStorage(join(directory, "primary")),
      new LocalTombstoneStore({
        directory: journalDirectory,
        backupDirectory,
        originId: ORIGIN,
      }),
      { hashingKey: db.config.hashingKey },
    );
    await privacy.requestDeletion(
      {
        ...actor,
        kind: "member",
        workspaceId: seeded.workspaceId,
        role: "owner",
      },
      { kind: "workspace" },
    );
  } finally {
    await privacy?.stop();
    await rm(directory, { recursive: true, force: true });
  }
}

async function jobQuery<
  T extends Record<string, unknown> = Record<string, unknown>,
>(
  jobs: Pool,
  workspaceId: string,
  sql: string,
  params: readonly unknown[] = [],
) {
  const client: PoolClient = await jobs.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.workspace_id', $1, true)", [
      workspaceId,
    ]);
    const result = await client.query<T>(sql, params as unknown[]);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The statement failed before the transaction opened.
    }
    throw error;
  } finally {
    client.release();
  }
}

async function requester(db: Disposable, seeded: FullCatalog): Promise<Actor> {
  const found = await db.root.query<{ membership_id: string; user_id: string }>(
    `SELECT m.id::text AS membership_id, m.user_id::text AS user_id
       FROM public.memberships m
       JOIN public.portability_jobs j
         ON j.requester_membership_id = m.id
        AND j.workspace_id = m.workspace_id
      WHERE j.id = $1::uuid`,
    [seeded.jobId],
  );
  if (found.rows.length !== 1)
    throw new Error("seeded export requester is missing");
  return {
    membershipId: found.rows[0]!.membership_id,
    userId: found.rows[0]!.user_id,
  };
}

/**
 * The catalog fixture inserts a running export with a raw cap and no
 * protocol_quota. up_to attaches metadata only on a queued admit row, so this
 * puts that seeded row back, reserves, claims it, and restores staging.
 */
async function prepareExport(
  db: Disposable,
  seeded: FullCatalog,
): Promise<Prepared> {
  const actor = await requester(db, seeded);
  await scopedRootQuery(
    db.root,
    seeded.workspaceId,
    `UPDATE public.portability_jobs
        SET temporary_byte_cap = NULL,
            quota_reservation_id = NULL,
            state = 'queued',
            phase = 'admit',
            lease_until = NULL
      WHERE id = $1::uuid
        AND workspace_id = $2::uuid`,
    [seeded.jobId, seeded.workspaceId],
  );
  const quota = new SelfhostProtocolQuota();
  const reserved = await withTenant(db.pool, seeded.workspaceId, async (tx) => {
    await tx.query(
      "SELECT id FROM public.workspaces WHERE id = $1::uuid FOR UPDATE",
      [seeded.workspaceId],
    );
    return quota.reserveTemporaryUpTo(tx, {
      jobId: seeded.jobId,
      kind: "export",
      archiveHash: null,
      maximumBytes: "67108864",
    });
  });
  const claimed = await db.jobs.query<{ id: string; fence: number }>(
    "SELECT id::text, fence FROM public.claim_portability_job() WHERE id = $1::uuid",
    [seeded.jobId],
  );
  if (claimed.rows.length !== 1)
    throw new Error("seeded export was not claimed");
  const staged = await scopedRootQuery(
    db.root,
    seeded.workspaceId,
    `UPDATE public.portability_jobs
        SET phase = 'staging'
      WHERE id = $1::uuid
        AND workspace_id = $2::uuid
        AND state = 'running'
        AND phase = 'admit'
        AND fence = $3::integer`,
    [seeded.jobId, seeded.workspaceId, claimed.rows[0]!.fence],
  );
  if (staged.rowCount !== 1)
    throw new Error("claimed export did not return to staging");
  return {
    db,
    seeded,
    quota,
    actor,
    reservationId: reserved.id,
    fence: claimed.rows[0]!.fence,
    writerId: randomUUID(),
    objectId: randomUUID(),
    writerOrigin: randomUUID(),
    archiveHash: archiveHash(`export:${seeded.jobId}`),
  };
}

function captureInput(prepared: Prepared): CaptureExportInput {
  return {
    jobId: prepared.seeded.jobId,
    fence: prepared.fence,
    workspaceId: prepared.seeded.workspaceId,
    siteIds: [prepared.seeded.siteId],
    entities: [...ENTITY_NAMES],
    limits: {
      statementTimeoutMs: 10_000,
      jobTimeoutMs: 10_000,
      maxRows: 1000,
      maxArchiveBytes: EXPORT_ARCHIVE_BUDGET,
    },
    journalClaim: {
      cursor: "0",
      digest: DIGEST,
      sampledOutsideTransaction: true,
    },
    operator: {
      originId: ORIGIN,
      ledgerId: LEDGER,
      privacyEpoch: "0",
    },
    signal: undefined,
  };
}

async function pin(
  prepared: Prepared,
  gate: string | null,
  digest = DIGEST,
): Promise<void> {
  await jobQuery(
    prepared.db.jobs,
    prepared.seeded.workspaceId,
    `SELECT public.portability_export_pin_source(
       $1::uuid, $2::integer, $3::uuid, $4::uuid, $5::timestamptz, $6::numeric, $7::text, $8::uuid
     )`,
    [
      prepared.seeded.jobId,
      prepared.fence,
      ORIGIN,
      LEDGER,
      REQUIRED_FROM,
      0,
      digest,
      gate,
    ],
  );
}

async function capture(
  prepared: Prepared,
): Promise<{ before: Date; after: Date }> {
  await jobQuery(
    prepared.db.jobs,
    prepared.seeded.workspaceId,
    "SELECT public.portability_heartbeat($1::uuid, $2::integer)",
    [prepared.seeded.jobId, prepared.fence],
  );
  const before = (
    await prepared.db.root.query<{ t: Date }>("SELECT clock_timestamp() AS t")
  ).rows[0]!.t;
  await new PortabilityExportSnapshotStore(prepared.db.jobs).capture(
    captureInput(prepared),
  );
  const after = (
    await prepared.db.root.query<{ t: Date }>("SELECT clock_timestamp() AS t")
  ).rows[0]!.t;
  return { before, after };
}

async function registerWriter(
  prepared: Prepared,
  writerId: string,
  objectId: string,
): Promise<void> {
  await jobQuery(
    prepared.db.jobs,
    prepared.seeded.workspaceId,
    "SELECT public.portability_heartbeat($1::uuid, $2::integer)",
    [prepared.seeded.jobId, prepared.fence],
  );
  await jobQuery(
    prepared.db.jobs,
    prepared.seeded.workspaceId,
    `SELECT writer_id, object_key
       FROM public.portability_register_writer($1::uuid, $2::integer, $3::uuid, $4::uuid, 'export', $5::uuid, 'local')`,
    [
      prepared.seeded.jobId,
      prepared.fence,
      writerId,
      objectId,
      prepared.writerOrigin,
    ],
  );
}

async function settleWriter(
  prepared: Prepared,
  writerId: string,
): Promise<void> {
  await jobQuery(
    prepared.db.jobs,
    prepared.seeded.workspaceId,
    "SELECT public.portability_writer_terminal($1::uuid, $2::integer, $3::uuid, $4::uuid)",
    [prepared.seeded.jobId, prepared.fence, writerId, prepared.writerOrigin],
  );
}

async function recordVerified(
  prepared: Prepared,
  objectId: string,
  writerId: string,
  hash: string,
  fence = prepared.fence,
): Promise<void> {
  await jobQuery(
    prepared.db.jobs,
    prepared.seeded.workspaceId,
    `SELECT public.portability_export_record_verified(
       $1::uuid, $2::integer, $3::uuid, $4::uuid, $5::uuid, $6::text, $7::bigint
     )`,
    [
      prepared.seeded.jobId,
      fence,
      objectId,
      writerId,
      prepared.writerOrigin,
      hash,
      ARCHIVE_BYTES,
    ],
  );
}

async function bindAndCommit(tx: TenantTx, prepared: Prepared): Promise<void> {
  await tx.query(
    "SELECT id FROM public.workspaces WHERE id = $1::uuid FOR UPDATE",
    [prepared.seeded.workspaceId],
  );
  await prepared.quota.bindArchive(tx, {
    reservationId: prepared.reservationId,
    jobId: prepared.seeded.jobId,
    archiveHash: prepared.archiveHash,
  });
  await prepared.quota.commit(tx, {
    reservationId: prepared.reservationId,
    jobId: prepared.seeded.jobId,
    actualBytes: String(ARCHIVE_BYTES),
  });
}

async function publish(
  tx: TenantTx,
  prepared: Prepared,
  fence = prepared.fence,
): Promise<void> {
  await tx.query(
    "SELECT public.portability_export_publish($1::uuid, $2::integer, $3::uuid, $4::text)",
    [
      prepared.seeded.jobId,
      fence,
      prepared.actor.membershipId,
      prepared.actor.userId,
    ],
  );
}

async function provenanceCount(
  db: Disposable,
  workspaceId: string,
  jobId: string,
): Promise<number> {
  const result = await db.root.query<{ n: number }>(
    `SELECT count(*)::integer AS n
       FROM public.portability_export_provenance
      WHERE artifact_id = $1::uuid
        AND workspace_id = $2::uuid`,
    [jobId, workspaceId],
  );
  return result.rows[0]!.n;
}

test("a captured export publishes one proof and an internal download descriptor", async () => {
  await useFixture(async (db, seeded) => {
    const prepared = await prepareExport(db, seeded);
    await pin(prepared, null);
    await capture(prepared);
    await registerWriter(prepared, prepared.writerId, prepared.objectId);
    await settleWriter(prepared, prepared.writerId);
    await recordVerified(
      prepared,
      prepared.objectId,
      prepared.writerId,
      prepared.archiveHash,
    );
    const sealed = await db.root.query<{
      state: string;
      phase: string;
      object_state: string;
    }>(
      `SELECT j.state, j.phase, o.state AS object_state
         FROM public.portability_jobs j
         JOIN public.portability_objects o ON o.job_id = j.id AND o.object_id = $2::uuid
        WHERE j.id = $1::uuid`,
      [seeded.jobId, prepared.objectId],
    );
    expect(sealed.rows[0]!).toEqual({
      state: "running",
      phase: "objects",
      object_state: "ready",
    });

    await withTenant(db.pool, seeded.workspaceId, async (tx) => {
      await bindAndCommit(tx, prepared);
      await publish(tx, prepared);
    });

    const published = await db.root.query<{
      state: string;
      phase: string;
      expires_lower: boolean;
      expires_upper: boolean;
    }>(
      `SELECT state, phase,
              expires_at > clock_timestamp() + interval '23 hours' AS expires_lower,
              expires_at < clock_timestamp() + interval '25 hours' AS expires_upper
         FROM public.portability_jobs
        WHERE id = $1::uuid`,
      [seeded.jobId],
    );
    expect(published.rows[0]!).toEqual({
      state: "completed",
      phase: "done",
      expires_lower: true,
      expires_upper: true,
    });
    const columns = await db.root.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'portability_export_provenance'
        ORDER BY column_name`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual(
      PROVENANCE_COLUMNS,
    );
    const foreignKeys = await db.root.query<{ n: number }>(
      `SELECT count(*)::integer AS n
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname = 'portability_export_provenance'
          AND c.contype = 'f'
          AND c.confrelid = 'public.portability_jobs'::regclass`,
    );
    expect(foreignKeys.rows[0]!.n).toBe(0);
    const stored = await db.root.query<{
      artifact_id: string;
      workspace_id: string;
      archive_hash: string;
      archive_object_id: string;
      archive_bytes: string;
      source_origin_id: string;
      source_ledger_id: string;
      through_digest: string;
      source_gate_id: string | null;
    }>(
      `SELECT artifact_id::text, workspace_id::text, archive_hash, archive_object_id::text, archive_bytes::text,
              source_origin_id::text, source_ledger_id::text, through_digest, source_gate_id::text
         FROM public.portability_export_provenance
        WHERE artifact_id = $1::uuid`,
      [seeded.jobId],
    );
    expect(stored.rows[0]!).toEqual({
      artifact_id: seeded.jobId,
      workspace_id: seeded.workspaceId,
      archive_hash: prepared.archiveHash,
      archive_object_id: prepared.objectId,
      archive_bytes: String(ARCHIVE_BYTES),
      source_origin_id: ORIGIN,
      source_ledger_id: LEDGER,
      through_digest: DIGEST,
      source_gate_id: null,
    });

    const proof = await jobQuery<{ proof: Record<string, unknown> }>(
      db.jobs,
      seeded.workspaceId,
      "SELECT public.portability_completed_export_proof($1::uuid, $2::uuid, $3::text) AS proof",
      [seeded.workspaceId, seeded.jobId, prepared.archiveHash],
    );
    expect(Object.keys(proof.rows[0]!.proof).sort()).toEqual(
      PROVENANCE_COLUMNS.filter(
        (column) => column !== "archive_object_id",
      ).sort(),
    );
    expect(proof.rows[0]!.proof).toMatchObject({
      artifact_id: seeded.jobId,
      workspace_id: seeded.workspaceId,
      archive_hash: prepared.archiveHash,
      source_origin_id: ORIGIN,
      source_ledger_id: LEDGER,
      through_digest: DIGEST,
      source_gate_id: null,
    });
    expect(JSON.stringify(proof.rows[0]!.proof)).not.toMatch(
      /requester|payload|secret|password|token_hash/,
    );

    const objectKey = `portability-spool/${seeded.jobId}/${prepared.objectId}`;
    const downloaded = await withTenant(db.pool, seeded.workspaceId, (tx) =>
      tx.query<{ descriptor: Record<string, unknown> }>(
        "SELECT public.portability_export_download($1::uuid, $2::uuid, $3::text) AS descriptor",
        [seeded.jobId, prepared.actor.membershipId, prepared.actor.userId],
      ),
    );
    expect(downloaded.rows[0]!.descriptor).toMatchObject({
      object_key: objectKey,
      sha256: prepared.archiveHash,
      fence: prepared.fence,
    });
    expect(String(downloaded.rows[0]!.descriptor.bytes)).toBe(
      String(ARCHIVE_BYTES),
    );
    expect(downloaded.rows[0]!.descriptor.expires_at).toBeTruthy();
    const status = await withTenant(db.pool, seeded.workspaceId, (tx) =>
      tx.query<{ status: unknown }>(
        "SELECT public.portability_job_status($1::uuid, $2::uuid, $3::text) AS status",
        [seeded.jobId, prepared.actor.membershipId, prepared.actor.userId],
      ),
    );
    expect(JSON.stringify(status.rows[0]!.status)).not.toContain(objectKey);

    const agent = (await db.member("agent", seeded.workspaceId)).actor;
    await expectSqlState(
      () =>
        withTenant(db.pool, seeded.workspaceId, (tx) =>
          tx.query(
            "SELECT public.portability_export_download($1::uuid, $2::uuid, $3::text)",
            [seeded.jobId, agent.membershipId, agent.userId],
          ),
        ),
      "42501",
    );
    await scopedRootQuery(
      db.root,
      seeded.workspaceId,
      "UPDATE public.portability_jobs SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid",
      [seeded.jobId],
    );
    await expectSqlState(
      () =>
        withTenant(db.pool, seeded.workspaceId, (tx) =>
          tx.query(
            "SELECT public.portability_export_download($1::uuid, $2::uuid, $3::text)",
            [seeded.jobId, prepared.actor.membershipId, prepared.actor.userId],
          ),
        ),
      "42501",
    );
    const retained = await jobQuery<{ hash: string }>(
      db.jobs,
      seeded.workspaceId,
      "SELECT public.portability_completed_export_proof($1::uuid, $2::uuid, $3::text)->>'archive_hash' AS hash",
      [seeded.workspaceId, seeded.jobId, prepared.archiveHash],
    );
    expect(retained.rows[0]!.hash).toBe(prepared.archiveHash);
  });
}, 120_000);

test("tenant and auth roles cannot record verification or read the proof", async () => {
  await useFixture(async (db, seeded) => {
    const hash = archiveHash("grant");
    await expectSqlState(
      () =>
        withTenant(db.pool, seeded.workspaceId, (tx) =>
          tx.query(
            `SELECT public.portability_export_record_verified(
               $1::uuid, 1, $2::uuid, $3::uuid, $4::uuid, $5::text, 1::bigint
             )`,
            [seeded.jobId, randomUUID(), randomUUID(), randomUUID(), hash],
          ),
        ),
      "42501",
    );
    await expectSqlState(
      () =>
        withTenant(db.pool, seeded.workspaceId, (tx) =>
          tx.query(
            "SELECT public.portability_completed_export_proof($1::uuid, $2::uuid, $3::text)",
            [seeded.workspaceId, seeded.jobId, hash],
          ),
        ),
      "42501",
    );
    await expectSqlState(
      () =>
        db.auth.query(
          "SELECT public.portability_completed_export_proof($1::uuid, $2::uuid, $3::text)",
          [seeded.workspaceId, seeded.jobId, hash],
        ),
      "42501",
    );
  });
}, 120_000);

test("an unfinished writer, a changed receipt, and a stale fence are refused", async () => {
  await useFixture(async (db, seeded) => {
    const prepared = await prepareExport(db, seeded);
    await pin(prepared, null);
    await capture(prepared);
    await registerWriter(prepared, prepared.writerId, prepared.objectId);
    await expectSqlState(
      () =>
        recordVerified(
          prepared,
          prepared.objectId,
          prepared.writerId,
          prepared.archiveHash,
        ),
      "42501",
    );
    await settleWriter(prepared, prepared.writerId);
    await recordVerified(
      prepared,
      prepared.objectId,
      prepared.writerId,
      prepared.archiveHash,
    );
    await recordVerified(
      prepared,
      prepared.objectId,
      prepared.writerId,
      prepared.archiveHash,
    );
    await expectSqlState(
      () =>
        recordVerified(
          prepared,
          prepared.objectId,
          prepared.writerId,
          archiveHash("changed"),
        ),
      "23505",
    );
    await expectSqlState(
      () =>
        recordVerified(
          prepared,
          prepared.objectId,
          prepared.writerId,
          prepared.archiveHash,
          prepared.fence + 1,
        ),
      "42501",
    );
    const unknownWriter = randomUUID();
    const unknownObject = randomUUID();
    await registerWriter(prepared, unknownWriter, unknownObject);
    await jobQuery(
      db.jobs,
      seeded.workspaceId,
      "SELECT public.portability_writer_unknown($1::uuid, $2::integer, $3::uuid, $4::uuid)",
      [seeded.jobId, prepared.fence, unknownWriter, prepared.writerOrigin],
    );
    await expectSqlState(
      () =>
        recordVerified(
          prepared,
          unknownObject,
          unknownWriter,
          prepared.archiveHash,
        ),
      "42501",
    );
    const job = await db.root.query<{ state: string }>(
      "SELECT state FROM public.portability_jobs WHERE id = $1::uuid",
      [seeded.jobId],
    );
    expect(job.rows[0]!.state).toBe("running");
    expect(await provenanceCount(db, seeded.workspaceId, seeded.jobId)).toBe(0);
  });
}, 120_000);

test("the source pin is immutable and snapshot_at is the capture transaction time", async () => {
  await useFixture(async (db, seeded) => {
    const prepared = await prepareExport(db, seeded);
    await expectSqlState(() => pin(prepared, randomUUID()), "42501");
    const untouched = await db.root.query<{
      origin: string | null;
      ledger: string | null;
      source_workspace: string | null;
      gate: string | null;
    }>(
      `SELECT source_origin_id::text AS origin,
              source_ledger_id::text AS ledger,
              source_workspace_id::text AS source_workspace,
              source_gate_id::text AS gate
         FROM public.portability_jobs
        WHERE id = $1::uuid`,
      [seeded.jobId],
    );
    expect(untouched.rows[0]!).toEqual({
      origin: null,
      ledger: null,
      source_workspace: null,
      gate: null,
    });
    await pin(prepared, null);
    await pin(prepared, null);
    await expectSqlState(
      () => pin(prepared, null, archiveHash("other-head")),
      "23505",
    );
    await expectSqlState(() => pin(prepared, randomUUID()), "42501");
    const pinned = await db.root.query<{
      origin: string;
      ledger: string;
      source_workspace: string;
      gate: string | null;
      digest: string;
    }>(
      `SELECT source_origin_id::text AS origin,
              source_ledger_id::text AS ledger,
              source_workspace_id::text AS source_workspace,
              source_gate_id::text AS gate,
              through_digest AS digest
         FROM public.portability_jobs
        WHERE id = $1::uuid`,
      [seeded.jobId],
    );
    expect(pinned.rows[0]!).toEqual({
      origin: ORIGIN,
      ledger: LEDGER,
      source_workspace: seeded.workspaceId,
      gate: null,
      digest: DIGEST,
    });
    const window = await capture(prepared);
    const stamped = await db.root.query<{
      snapshot_at: Date;
      required_from: Date;
      phase: string;
    }>(
      `SELECT snapshot_at, required_from, phase
         FROM public.portability_jobs
        WHERE id = $1::uuid`,
      [seeded.jobId],
    );
    expect(stamped.rows[0]!.phase).toBe("objects");
    expect(stamped.rows[0]!.snapshot_at.getTime()).toBeGreaterThanOrEqual(
      window.before.getTime(),
    );
    expect(stamped.rows[0]!.snapshot_at.getTime()).toBeLessThanOrEqual(
      window.after.getTime(),
    );
    expect(stamped.rows[0]!.snapshot_at.getTime()).not.toBe(
      stamped.rows[0]!.required_from.getTime(),
    );
  });
}, 120_000);

test("provenance survives spool cleanup and a workspace privacy barrier removes it", async () => {
  await useFixture(async (db, seeded) => {
    const prepared = await prepareExport(db, seeded);
    await pin(prepared, null);
    await capture(prepared);
    await registerWriter(prepared, prepared.writerId, prepared.objectId);
    await settleWriter(prepared, prepared.writerId);
    await recordVerified(
      prepared,
      prepared.objectId,
      prepared.writerId,
      prepared.archiveHash,
    );
    await withTenant(db.pool, seeded.workspaceId, async (tx) => {
      await bindAndCommit(tx, prepared);
      await publish(tx, prepared);
    });

    // Fixture cleanup simulator, not production GC. Deletes only this job's terminal spool.
    const client = await db.root.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.workspace_id', $1, true)", [
        seeded.workspaceId,
      ]);
      await client.query(
        "DELETE FROM public.portability_writers WHERE job_id = $1::uuid AND workspace_id = $2::uuid",
        [seeded.jobId, seeded.workspaceId],
      );
      await client.query(
        "DELETE FROM public.portability_objects WHERE job_id = $1::uuid AND workspace_id = $2::uuid",
        [seeded.jobId, seeded.workspaceId],
      );
      await client.query(
        "DELETE FROM public.portability_rows WHERE job_id = $1::uuid AND workspace_id = $2::uuid",
        [seeded.jobId, seeded.workspaceId],
      );
      await client.query(
        "DELETE FROM public.portability_idmaps WHERE job_id = $1::uuid AND workspace_id = $2::uuid",
        [seeded.jobId, seeded.workspaceId],
      );
      await client.query(
        "DELETE FROM public.portability_jobs WHERE id = $1::uuid AND workspace_id = $2::uuid",
        [seeded.jobId, seeded.workspaceId],
      );
      await client.query("COMMIT");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The transaction was already closed.
      }
      throw error;
    } finally {
      client.release();
    }

    expect(await provenanceCount(db, seeded.workspaceId, seeded.jobId)).toBe(1);
    const proof = await jobQuery<{ hash: string }>(
      db.jobs,
      seeded.workspaceId,
      "SELECT public.portability_completed_export_proof($1::uuid, $2::uuid, $3::text)->>'archive_hash' AS hash",
      [seeded.workspaceId, seeded.jobId, prepared.archiveHash],
    );
    expect(proof.rows[0]!.hash).toBe(prepared.archiveHash);

    await requestWorkspaceBarrier(prepared);
    const workspace = await db.root.query<{ n: number; lifecycle: string }>(
      "SELECT count(*)::integer AS n, min(lifecycle) AS lifecycle FROM public.workspaces WHERE id = $1::uuid",
      [seeded.workspaceId],
    );
    expect(workspace.rows[0]!).toEqual({ n: 1, lifecycle: "deleting" });
    expect(await provenanceCount(db, seeded.workspaceId, seeded.jobId)).toBe(0);
    await expectSqlState(
      () =>
        jobQuery(
          db.jobs,
          seeded.workspaceId,
          "SELECT public.portability_completed_export_proof($1::uuid, $2::uuid, $3::text)",
          [seeded.workspaceId, seeded.jobId, prepared.archiveHash],
        ),
      "42501",
    );
  });
}, 120_000);

test("a privacy barrier inserted after verification refuses publish", async () => {
  await useFixture(async (db, seeded) => {
    const prepared = await prepareExport(db, seeded);
    await pin(prepared, null);
    await capture(prepared);
    await registerWriter(prepared, prepared.writerId, prepared.objectId);
    await settleWriter(prepared, prepared.writerId);
    await recordVerified(
      prepared,
      prepared.objectId,
      prepared.writerId,
      prepared.archiveHash,
    );
    await withTenant(db.pool, seeded.workspaceId, async (tx) => {
      await bindAndCommit(tx, prepared);
    });
    await requestWorkspaceBarrier(prepared);
    await expectSqlState(
      () =>
        withTenant(db.pool, seeded.workspaceId, async (tx) =>
          publish(tx, prepared),
        ),
      "42501",
    );
    const job = await db.root.query<{ state: string }>(
      "SELECT state FROM public.portability_jobs WHERE id = $1::uuid",
      [seeded.jobId],
    );
    expect(job.rows[0]!.state).not.toBe("completed");
    expect(await provenanceCount(db, seeded.workspaceId, seeded.jobId)).toBe(0);
  });
}, 120_000);

test("a failed publish rolls back the quota commit in the same transaction", async () => {
  await useFixture(async (db, seeded) => {
    const prepared = await prepareExport(db, seeded);
    await pin(prepared, null);
    await capture(prepared);
    await registerWriter(prepared, prepared.writerId, prepared.objectId);
    await settleWriter(prepared, prepared.writerId);
    await recordVerified(
      prepared,
      prepared.objectId,
      prepared.writerId,
      prepared.archiveHash,
    );
    await expectSqlState(
      () =>
        withTenant(db.pool, seeded.workspaceId, async (tx) => {
          await bindAndCommit(tx, prepared);
          await publish(tx, prepared, prepared.fence + 1);
        }),
      "42501",
    );
    const quota = await db.root.query<{
      state: string | null;
      bound: string | null;
      actual: string | null;
      job_state: string;
    }>(
      `SELECT protocol_quota->>'state' AS state,
              protocol_quota->>'boundArchiveHash' AS bound,
              protocol_quota->>'actualBytes' AS actual,
              state AS job_state
         FROM public.portability_jobs
        WHERE id = $1::uuid`,
      [seeded.jobId],
    );
    expect(quota.rows[0]!).toEqual({
      state: "reserved",
      bound: null,
      actual: null,
      job_state: "running",
    });
    expect(await provenanceCount(db, seeded.workspaceId, seeded.jobId)).toBe(0);
  });
}, 120_000);
