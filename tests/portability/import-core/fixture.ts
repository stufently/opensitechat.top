/**
 * Import admission using the complete production migration.
 * A missing capability fails rather than being mistaken for an authorization denial.
 * 42501 is only a real denial. Prepare copies the measured validation and does
 * not write business rows or change workspace lifecycle. Quota admission is the
 * real SelfhostProtocolQuota reserve in the same tenant transaction.
 */
import { randomUUID } from "node:crypto";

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

async function _countJobs(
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

export {
  withImportValidation,
  loadActor,
  uploadFixtureArchive,
  readValidatedArchive,
  requestValidation,
  claimJob,
  completeValidation,
  expectSqlState,
  withTenant,
  quota,
  importDimensions,
  applyImportAdmission,
  validatedJob,
};
export type { Db };
