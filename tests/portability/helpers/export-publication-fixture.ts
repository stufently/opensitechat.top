import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Pool, PoolClient } from "pg";
import { expect, test } from "vitest";
import { SelfhostProtocolQuota } from "../../../packages/adapters/src/portability/selfhost-protocol-quota.js";
import {
  withTenant,
  type TenantTx,
} from "../../../packages/db/src/tenant-transaction.js";
import { PortabilityExportSnapshotStore } from "../../../packages/adapters/src/portability/export-snapshot-store.js";
import { attachmentDatabase } from "./database.js";
import {
  EXPORT_ARCHIVE_BUDGET,
  type CaptureExportInput,
} from "../../../packages/domain/src/portability/export-snapshot.js";
import { ENTITY_NAMES } from "../../../packages/domain/src/portability/protocol/archive-types.js";
import {
  seedFullCatalog,
  type FullCatalog,
} from "./export-full-catalog-fixture.js";
import { scopedRootQuery } from "./export-provenance-fixture.js";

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

export { useFixture, prepareExport, pin, capture, jobQuery };
export type { Prepared, Disposable };
