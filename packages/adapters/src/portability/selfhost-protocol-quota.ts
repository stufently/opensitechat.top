import { DomainError } from "../../../contracts/src/common.js";
import type { TenantTx } from "../../../db/src/tenant-transaction.js";
import type {
  PortabilityPreview,
  PortabilityQuotaInput,
  PortabilityQuotaPort,
  PortabilityReserveInput,
} from "../../../domain/src/ports/portability-quota.js";

/** 10 GiB expanded archive plus 64 MiB upload framing. */
const BYTE_CEILING = 10804527104n;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const CANONICAL_BYTES = /^(0|[1-9][0-9]*)$/;
const QUOTA_EXCEEDED =
  /^quota_exceeded:(sites|staff|storageBytes|knowledgeSources|knowledgeChunks|monthlyDialogs)$/;

/**
 * Self-hosted protocol quota. The caller owns the tenant transaction.
 * This type does not open a pool, a connection, or a transaction.
 * Closed dimension checks stay in portability_quota_dimensions.
 */
export class SelfhostProtocolQuota implements PortabilityQuotaPort {
  async preview(
    tx: TenantTx,
    input: PortabilityQuotaInput,
  ): Promise<PortabilityPreview> {
    const dimensions = dimensionPayload(input);
    const result = await call(
      tx,
      "SELECT public.portability_selfhost_quota_preview($1::jsonb) AS preview",
      [dimensions],
    );
    return previewFromRow(result.rows);
  }

  async reserve(
    tx: TenantTx,
    input: PortabilityReserveInput,
  ): Promise<{ id: string }> {
    const jobId = requireUuid(input?.jobId);
    const archiveHash = requireOptionalHash(input?.archiveHash);
    const dimensions = dimensionPayload(input);
    const result = await call(
      tx,
      "SELECT public.portability_selfhost_quota_reserve($1::uuid, $2::jsonb, $3::text) AS id",
      [jobId, dimensions, archiveHash],
    );
    return { id: idFromRow(result.rows) };
  }

  async reserveTemporaryUpTo(
    tx: TenantTx,
    input: {
      jobId: string;
      kind: "upload" | "export";
      archiveHash: string | null;
      maximumBytes: string;
    },
  ): Promise<{ id: string; reservedBytes: string }> {
    const jobId = requireUuid(input?.jobId);
    if (input?.kind !== "upload" && input?.kind !== "export") {
      throw new DomainError(400, "PORTABILITY_INPUT_INVALID");
    }
    const archiveHash = requireOptionalHash(input.archiveHash);
    const maximumBytes = requireBytes(input.maximumBytes, 1n, BYTE_CEILING);
    const result = await call(
      tx,
      `SELECT id, reserved_bytes::text AS reserved_bytes
         FROM public.portability_selfhost_quota_up_to($1::uuid, $2::text, $3::bigint, $4::text)`,
      [jobId, input.kind, maximumBytes, archiveHash],
    );
    if (result.rows.length !== 1) throw unavailable();
    const id = requireUuid(result.rows[0]?.id, unavailable());
    const reservedBytes = grantedBytes(
      result.rows[0]?.reserved_bytes,
      maximumBytes,
    );
    return { id, reservedBytes };
  }

  async bindArchive(
    tx: TenantTx,
    input: { reservationId: string; jobId: string; archiveHash: string },
  ): Promise<void> {
    const jobId = requireUuid(input?.jobId);
    const reservationId = requireUuid(input?.reservationId);
    const archiveHash = requireHash(input?.archiveHash);
    const result = await call(
      tx,
      "SELECT public.portability_selfhost_quota_bind($1::uuid, $2::uuid, $3::text)",
      [jobId, reservationId, archiveHash],
    );
    if (result.rows.length !== 1) throw unavailable();
  }

  async commit(
    tx: TenantTx,
    input: { reservationId: string; jobId: string; actualBytes: string },
  ): Promise<void> {
    const jobId = requireUuid(input?.jobId);
    const reservationId = requireUuid(input?.reservationId);
    const actualBytes = requireBytes(input?.actualBytes, 0n, BYTE_CEILING);
    const result = await call(
      tx,
      "SELECT public.portability_selfhost_quota_commit($1::uuid, $2::uuid, $3::bigint)",
      [jobId, reservationId, actualBytes],
    );
    if (result.rows.length !== 1) throw unavailable();
  }

  async release(
    tx: TenantTx,
    input: { reservationId: string; jobId: string },
  ): Promise<void> {
    const jobId = requireUuid(input?.jobId);
    const reservationId = requireUuid(input?.reservationId);
    const result = await call(
      tx,
      "SELECT public.portability_selfhost_quota_release($1::uuid, $2::uuid)",
      [jobId, reservationId],
    );
    if (result.rows.length !== 1) throw unavailable();
  }
}

async function call(tx: TenantTx, sql: string, params: readonly unknown[]) {
  try {
    return await tx.query(sql, params as unknown[]);
  } catch (error) {
    throw mapQuotaError(error);
  }
}

function dimensionPayload(input: PortabilityQuotaInput): string {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new DomainError(400, "PORTABILITY_INPUT_INVALID");
  }
  const source = input as unknown as Record<string, unknown>;
  const body: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    if (key === "jobId" || key === "archiveHash") continue;
    body[key] = source[key];
  }
  assertDimensionTree(body);
  requireBytes(body.temporaryBytes, 0n, BYTE_CEILING);
  requireBytes(body.materializedBytes, 0n, BYTE_CEILING);
  try {
    return JSON.stringify(body);
  } catch {
    throw new DomainError(400, "PORTABILITY_INPUT_INVALID");
  }
}

function assertDimensionTree(value: unknown): void {
  if (value === null) throw new DomainError(400, "PORTABILITY_INPUT_INVALID");
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new DomainError(400, "PORTABILITY_INPUT_INVALID");
    return;
  }
  if (
    typeof value === "bigint" ||
    typeof value === "function" ||
    typeof value === "symbol"
  ) {
    throw new DomainError(400, "PORTABILITY_INPUT_INVALID");
  }
  if (Array.isArray(value)) {
    for (const item of value) assertDimensionTree(item);
    return;
  }
  if (typeof value === "object") {
    for (const nested of Object.values(value as Record<string, unknown>))
      assertDimensionTree(nested);
  }
}

function requireBytes(
  value: unknown,
  minimum: bigint,
  maximum: bigint,
): string {
  if (typeof value !== "string" || !CANONICAL_BYTES.test(value)) {
    throw new DomainError(400, "PORTABILITY_INPUT_INVALID");
  }
  let parsed: bigint;
  try {
    parsed = BigInt(value);
  } catch {
    throw new DomainError(400, "PORTABILITY_INPUT_INVALID");
  }
  if (parsed < minimum || parsed > maximum)
    throw new DomainError(400, "PORTABILITY_INPUT_INVALID");
  return value;
}

function requireUuid(
  value: unknown,
  invalid: DomainError = new DomainError(400, "PORTABILITY_INPUT_INVALID"),
): string {
  if (typeof value !== "string" || !UUID.test(value)) throw invalid;
  return value;
}

function requireHash(value: unknown): string {
  if (typeof value !== "string" || !SHA256.test(value)) {
    throw new DomainError(400, "PORTABILITY_INPUT_INVALID");
  }
  return value;
}

function requireOptionalHash(value: unknown): string | null {
  if (value === null) return null;
  return requireHash(value);
}

function idFromRow(rows: unknown[]): string {
  if (!Array.isArray(rows) || rows.length !== 1) throw unavailable();
  const row = rows[0];
  if (row === null || typeof row !== "object") throw unavailable();
  return requireUuid((row as { id?: unknown }).id, unavailable());
}

function previewFromRow(rows: unknown[]): PortabilityPreview {
  if (!Array.isArray(rows) || rows.length !== 1) throw unavailable();
  const row = rows[0];
  if (row === null || typeof row !== "object") throw unavailable();
  let body: unknown = (row as { preview?: unknown }).preview;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      throw unavailable();
    }
  }
  if (body === null || typeof body !== "object" || Array.isArray(body))
    throw unavailable();
  const allowed = (body as { allowed?: unknown }).allowed;
  const violations = (body as { violations?: unknown }).violations;
  if (typeof allowed !== "boolean" || !Array.isArray(violations))
    throw unavailable();
  if (!violations.every((item) => typeof item === "string"))
    throw unavailable();
  return { allowed, violations };
}

function grantedBytes(value: unknown, requested: string): string {
  if (typeof value !== "string" || !CANONICAL_BYTES.test(value))
    throw unavailable();
  let granted: bigint;
  try {
    granted = BigInt(value);
  } catch {
    throw unavailable();
  }
  if (granted === 0n) throw new DomainError(429, "PORTABILITY_CAPACITY");
  if (granted < 1n || granted > BYTE_CEILING || granted > BigInt(requested))
    throw unavailable();
  return value;
}

function unavailable(): DomainError {
  return new DomainError(503, "PORTABILITY_UNAVAILABLE");
}

function mapQuotaError(error: unknown): DomainError {
  if (error instanceof DomainError) return error;
  const code = sqlState(error);
  const message = sqlMessage(error);
  if (code === "22023")
    return new DomainError(400, "PORTABILITY_INPUT_INVALID");
  if (code === "23505") return new DomainError(409, "PORTABILITY_CONFLICT");
  if (code === "P0001" && message.includes("insufficient_capacity")) {
    return new DomainError(429, "PORTABILITY_CAPACITY");
  }
  if (code === "P0001") {
    const resource = QUOTA_EXCEEDED.exec(message)?.[1];
    if (resource !== undefined) {
      return new DomainError(429, "QUOTA_EXCEEDED", { resource });
    }
  }
  if (code === "42501" && message.includes("workspace is not selfhosted"))
    return unavailable();
  if (code === "42501") return new DomainError(403, "PORTABILITY_FORBIDDEN");
  return unavailable();
}

function sqlState(error: unknown): string {
  if (typeof error !== "object" || error === null || !("code" in error))
    return "";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : "";
}

function sqlMessage(error: unknown): string {
  if (typeof error !== "object" || error === null || !("message" in error))
    return "";
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" ? message : "";
}
