import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { withTenant } from "../../../packages/db/src/tenant-transaction.js";
import { canonicalNdjsonLine } from "../../../packages/domain/src/portability/export-snapshot.js";

/**
 * Owned-database loader for the provenance tests. Applies 0044 and the four
 * private fragments. Not a SaaS quota, import, or publication proof.
 */

export const TIMEOUT_MS = 10_000;
const CAP = 67_108_864;

export async function applyFragments(root: Pool): Promise<void> {
  const applied = await root.query(
    "SELECT 1 FROM schema_migrations WHERE version = '0044-portability.sql'",
  );
  if (applied.rowCount !== 1) throw new Error("PORTABILITY_MIGRATION_MISSING");
}

export async function releaseAll(clients: PoolClient[]): Promise<void> {
  const pending = clients.splice(0);
  for (const client of pending) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The transaction was already closed or never began.
    }
    client.release();
  }
}

export async function openJob(
  jobs: Pool,
  workspaceId: string,
  held: PoolClient[],
): Promise<PoolClient> {
  const client = await jobs.connect();
  held.push(client);
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
  await client.query("SELECT set_config('app.workspace_id', $1, true)", [
    workspaceId,
  ]);
  await client.query("SET LOCAL statement_timeout = '10s'");
  return client;
}

export async function scopedRootQuery<
  T extends QueryResultRow = QueryResultRow,
>(
  root: Pool,
  workspaceId: string,
  sql: string,
  params: readonly unknown[] = [],
): Promise<QueryResult<T>> {
  return withTenant(root, workspaceId, (tx) =>
    tx.query<T>(sql, params as unknown[]),
  );
}

export async function latestWorkspace(
  root: Pool,
): Promise<{ workspaceId: string; membershipId: string }> {
  const workspaceId = (
    await root.query(
      `SELECT id FROM public.workspaces WHERE lifecycle = 'active' AND mode = 'selfhosted' ORDER BY created_at DESC LIMIT 1`,
    )
  ).rows[0]!.id as string;
  const membershipId = (
    await root.query(
      `SELECT id FROM public.memberships
        WHERE workspace_id = $1 AND role = 'owner' AND state = 'active'
        ORDER BY created_at DESC LIMIT 1`,
      [workspaceId],
    )
  ).rows[0]!.id as string;
  return { workspaceId, membershipId };
}

export async function insertExportJob(
  root: Pool,
  workspaceId: string,
  membershipId: string,
  siteIds: string[],
): Promise<string> {
  const jobId = randomUUID();
  await root.query(
    `INSERT INTO public.portability_jobs (
       id, workspace_id, kind, state, phase, requester_membership_id,
       requester_hash, request_hash, idempotency_key, site_ids,
       quota_reservation_id, temporary_byte_cap, fence, lease_until
     ) VALUES (
       $1, $2, 'export', 'running', 'staging', $3,
       $4, $5, $6, $7::uuid[],
       $8, $9, 1, clock_timestamp() + interval '15 seconds'
     )`,
    [
      jobId,
      workspaceId,
      membershipId,
      "ab".repeat(32),
      "cd".repeat(32),
      randomUUID(),
      siteIds,
      randomUUID(),
      CAP,
    ],
  );
  return jobId;
}

export function lineDigest(payload: unknown): { hash: string; bytes: number } {
  const line = canonicalNdjsonLine(payload as Record<string, unknown>);
  return {
    hash: createHash("sha256").update(line).digest("hex"),
    bytes: line.byteLength,
  };
}

export async function stageRow(
  client: PoolClient,
  input: {
    jobId: string;
    entity: string;
    ordinal: number;
    sourceId: string;
    sourceScope: string;
    createdAt: string | null;
    sequence: string | number | null;
    payload: unknown;
    objectKey?: string | null;
  },
): Promise<void> {
  const digest = lineDigest(input.payload);
  await client.query(
    `SELECT public.portability_export_stage_row(
       $1::uuid, 1, $2::text, $3::bigint, $4::text, $5::uuid, $6::text, $7::bigint,
       $8::jsonb, $9::text, $10::integer, $11::text, $12::integer)`,
    [
      input.jobId,
      input.entity,
      input.ordinal,
      input.sourceId,
      input.sourceScope,
      input.createdAt,
      input.sequence,
      JSON.stringify(input.payload),
      digest.hash,
      digest.bytes,
      input.objectKey ?? null,
      TIMEOUT_MS,
    ],
  );
}
