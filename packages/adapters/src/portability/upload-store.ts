import { createHash, createHmac } from "node:crypto";
import type { Pool } from "pg";
import { DomainError } from "../../../contracts/src/common.js";
import type { PortabilityQuotaPort } from "../../../domain/src/ports/portability-quota.js";
import {
  UploadClosedError,
  UPLOAD_BYTE_CEILING,
  type UploadAdmission,
  type UploadBeginInput,
  type UploadJobStore,
  type UploadMeasurement,
} from "../../../domain/src/portability/upload-service.js";
import { withTenant } from "../../../db/src/tenant-transaction.js";

/**
 * Request digest version mixed into `portability_prepare_upload` request_hash.
 * Server maximum is the caller-supplied bigint, not the granted reservation.
 */
export const UPLOAD_REQUEST_VERSION = "portability.upload.request.v1";
const REQUESTER_VERSION = "portability.upload.requester.v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const CANONICAL_BYTES = /^(0|[1-9][0-9]*)$/;
const SPOOL = /^portability-spool\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/;

export type UploadStoreOptions = {
  readonly hashingKey: string;
};

type AdmitRow = {
  job_id?: unknown;
  workspace_id?: unknown;
  fence?: unknown;
  writer_id?: unknown;
  object_id?: unknown;
  object_key?: unknown;
  reservation_id?: unknown;
  temporary_byte_cap?: unknown;
};

/**
 * Tenant pool runs prepare, quota, admit, and complete.
 * Job pool runs only heartbeat, writer terminal, writer unknown, and abort.
 * Pool sizes stay in the root process config. This type does not open pools.
 */
export class PortabilityUploadStore implements UploadJobStore {
  constructor(
    private readonly tenantPool: Pool,
    private readonly jobPool: Pool,
    private readonly quota: PortabilityQuotaPort,
    private readonly options: UploadStoreOptions,
  ) {
    if (
      typeof options.hashingKey !== "string" ||
      options.hashingKey.length < 1 ||
      options.hashingKey.includes("\0")
    ) {
      throw new DomainError(500, "UPLOAD_STORE_CONFIG");
    }
  }

  async begin(input: UploadBeginInput): Promise<UploadAdmission> {
    const requested = requireBegin(input);
    try {
      return await withTenant(
        this.tenantPool,
        requested.workspaceId,
        async (tx) => {
          if (tx.workspaceId !== requested.workspaceId) {
            throw new UploadClosedError("UPLOAD_REFUSED");
          }
          const requestHash = uploadRequestHash(requested);
          const requesterHash = uploadRequesterHash(
            this.options.hashingKey,
            requested.userId,
          );
          const prepared = await tx.query(
            "SELECT public.portability_prepare_upload($1::uuid, $2::uuid, $3::text, $4::text, $5::text) AS id",
            [
              requested.jobId,
              requested.membershipId,
              requested.userId,
              requestHash,
              requesterHash,
            ],
          );
          if (
            prepared.rows.length !== 1 ||
            prepared.rows[0]?.id !== requested.jobId
          ) {
            throw new DomainError(500, "UPLOAD_ROW_INVALID");
          }
          const reserved = await this.quota.reserveTemporaryUpTo(tx, {
            jobId: requested.jobId,
            kind: "upload",
            archiveHash: null,
            maximumBytes: requested.maximumBytes.toString(10),
          });
          const reservedBytes = requireGrantedBytes(
            reserved,
            requested.maximumBytes,
          );
          const admitted = await tx.query(
            `SELECT job_id, workspace_id, fence, writer_id, object_id, object_key,
                  reservation_id, temporary_byte_cap
             FROM public.portability_admit_upload(
               $1::uuid, $2::uuid, $3::text, $4::uuid, $5::bigint, $6::uuid, $7::uuid, $8::uuid
             )`,
            [
              requested.jobId,
              requested.membershipId,
              requested.userId,
              reserved.id,
              reservedBytes.toString(10),
              requested.writerId,
              requested.objectId,
              requested.originId,
            ],
          );
          return admissionFromRow(
            admitted.rows,
            requested,
            reserved.id,
            reservedBytes,
          );
        },
      );
    } catch (error) {
      throw mapStoreError(error, new UploadClosedError("UPLOAD_REFUSED"));
    }
  }

  async heartbeat(admission: UploadAdmission): Promise<void> {
    const current = requireAdmission(admission);
    await this.jobCall(
      current.workspaceId,
      "SELECT public.portability_heartbeat($1::uuid, $2::integer)",
      [current.jobId, current.fence],
      new UploadClosedError("LEASE_LOST"),
    );
  }

  async finishLocalWriter(admission: UploadAdmission): Promise<void> {
    const current = requireAdmission(admission);
    await this.jobCall(
      current.workspaceId,
      "SELECT public.portability_writer_terminal($1::uuid, $2::integer, $3::uuid, $4::uuid)",
      [current.jobId, current.fence, current.writerId, current.originId],
      new UploadClosedError("UPLOAD_REFUSED"),
    );
  }

  async markWriterUnknown(admission: UploadAdmission): Promise<void> {
    const current = requireAdmission(admission);
    await this.jobCall(
      current.workspaceId,
      "SELECT public.portability_writer_unknown($1::uuid, $2::integer, $3::uuid, $4::uuid)",
      [current.jobId, current.fence, current.writerId, current.originId],
      new UploadClosedError("UPLOAD_REFUSED"),
    );
  }

  async publish(
    admission: UploadAdmission,
    measured: UploadMeasurement,
  ): Promise<void> {
    const current = requireAdmission(admission);
    const sha256 = requireSha256(measured?.sha256);
    const bytes = requireMeasuredBytes(measured?.bytes, current.maximumBytes);
    try {
      await withTenant(this.tenantPool, current.workspaceId, async (tx) => {
        if (tx.workspaceId !== current.workspaceId) {
          throw new UploadClosedError("PUBLISH_REFUSED");
        }
        const locked = await tx.query(
          "SELECT id FROM public.workspaces WHERE id = $1::uuid FOR UPDATE",
          [current.workspaceId],
        );
        if (
          locked.rows.length !== 1 ||
          locked.rows[0]?.id !== current.workspaceId
        ) {
          throw new UploadClosedError("PUBLISH_REFUSED");
        }
        await this.quota.bindArchive(tx, {
          reservationId: current.reservationId,
          jobId: current.jobId,
          archiveHash: sha256,
        });
        await this.quota.commit(tx, {
          reservationId: current.reservationId,
          jobId: current.jobId,
          actualBytes: bytes.toString(10),
        });
        const completed = await tx.query(
          `SELECT public.portability_complete_upload(
             $1::uuid, $2::integer, $3::uuid, $4::text, $5::uuid, $6::text, $7::bigint
           ) AS result`,
          [
            current.jobId,
            current.fence,
            current.membershipId,
            current.userId,
            current.objectId,
            sha256,
            bytes.toString(10),
          ],
        );
        requireCompleteJson(completed.rows, current.objectId, sha256, bytes);
        await tx.query(
          "SELECT public.portability_settle_temporary_hold($1::uuid,$2::integer)",
          [current.jobId, current.fence],
        );
      });
    } catch (error) {
      throw mapStoreError(error, new UploadClosedError("PUBLISH_REFUSED"));
    }
  }

  /**
   * Final abort signal. SQL owns idempotency of a repeated cleanup, including
   * a completed upload. This method does not release quota and does not delete
   * spool bytes. The object moves to `deleting` inside the abort function.
   */
  async enqueueCleanup(admission: UploadAdmission): Promise<void> {
    const current = requireAdmission(admission);
    await this.jobCall(
      current.workspaceId,
      "SELECT public.portability_abort_upload($1::uuid, $2::integer, $3::uuid, $4::uuid)",
      [current.jobId, current.fence, current.writerId, current.originId],
      new UploadClosedError("UPLOAD_REFUSED"),
    );
  }

  private async jobCall(
    workspaceId: string,
    sql: string,
    params: readonly unknown[],
    refused: UploadClosedError,
  ): Promise<void> {
    try {
      await withTenant(this.jobPool, workspaceId, async (tx) => {
        if (tx.workspaceId !== workspaceId) throw refused;
        await tx.query(sql, params as unknown[]);
      });
    } catch (error) {
      throw mapStoreError(error, refused);
    }
  }
}

export function uploadRequestHash(input: UploadBeginInput): string {
  const body = [
    UPLOAD_REQUEST_VERSION,
    input.jobId,
    input.workspaceId,
    input.membershipId,
    input.userId,
    input.originId,
    input.objectId,
    input.writerId,
    input.maximumBytes.toString(10),
  ].join("\0");
  return createHash("sha256").update(body, "utf8").digest("hex");
}

export function uploadRequesterHash(
  hashingKey: string,
  userId: string,
): string {
  return createHmac("sha256", hashingKey)
    .update(`${REQUESTER_VERSION}\0`)
    .update(userId, "utf8")
    .digest("hex");
}

function requireBegin(input: UploadBeginInput): UploadBeginInput {
  const jobId = requireUuid(input?.jobId);
  const writerId = requireUuid(input?.writerId);
  const objectId = requireUuid(input?.objectId);
  const originId = requireUuid(input?.originId);
  const workspaceId = requireUuid(input?.workspaceId);
  const membershipId = requireUuid(input?.membershipId);
  if (
    typeof input?.userId !== "string" ||
    input.userId.length < 1 ||
    input.userId.length > 256 ||
    input.userId.includes("\0")
  ) {
    throw new DomainError(400, "UPLOAD_INPUT_INVALID");
  }
  if (
    typeof input.maximumBytes !== "bigint" ||
    input.maximumBytes < 1n ||
    input.maximumBytes > UPLOAD_BYTE_CEILING
  ) {
    throw new DomainError(400, "UPLOAD_INPUT_INVALID");
  }
  return {
    jobId,
    writerId,
    objectId,
    originId,
    workspaceId,
    membershipId,
    userId: input.userId,
    maximumBytes: input.maximumBytes,
  };
}

function requireAdmission(admission: UploadAdmission): UploadAdmission {
  const current = requireBegin(admission);
  if (
    !Number.isSafeInteger(admission?.fence) ||
    admission.fence < 0 ||
    !UUID.test(admission.reservationId)
  ) {
    throw new DomainError(400, "UPLOAD_INPUT_INVALID");
  }
  const objectKey = `portability-spool/${current.jobId}/${current.objectId}`;
  if (admission.objectKey !== objectKey)
    throw new DomainError(400, "UPLOAD_INPUT_INVALID");
  return {
    ...current,
    fence: admission.fence,
    reservationId: admission.reservationId,
    objectKey,
  };
}

function requireGrantedBytes(
  reserved: { id?: unknown; reservedBytes?: unknown },
  requested: bigint,
): bigint {
  if (typeof reserved?.id !== "string" || !UUID.test(reserved.id)) {
    throw new DomainError(500, "UPLOAD_ROW_INVALID");
  }
  if (
    typeof reserved.reservedBytes !== "string" ||
    !CANONICAL_BYTES.test(reserved.reservedBytes)
  ) {
    throw new DomainError(500, "UPLOAD_ROW_INVALID");
  }
  const granted = BigInt(reserved.reservedBytes);
  if (granted === 0n) throw new DomainError(429, "UPLOAD_CAPACITY");
  if (granted < 1n || granted > requested || granted > UPLOAD_BYTE_CEILING) {
    throw new DomainError(500, "UPLOAD_ROW_INVALID");
  }
  return granted;
}

function admissionFromRow(
  rows: AdmitRow[],
  requested: UploadBeginInput,
  reservationId: string,
  reservedBytes: bigint,
): UploadAdmission {
  if (rows.length !== 1) throw new DomainError(500, "UPLOAD_ROW_INVALID");
  const row = rows[0] ?? {};
  const fence = requireFence(row.fence);
  const cap = requireCanonicalBigint(row.temporary_byte_cap);
  const objectKey = `portability-spool/${requested.jobId}/${requested.objectId}`;
  if (
    row.job_id !== requested.jobId ||
    row.workspace_id !== requested.workspaceId ||
    row.writer_id !== requested.writerId ||
    row.object_id !== requested.objectId ||
    row.reservation_id !== reservationId ||
    row.object_key !== objectKey ||
    !SPOOL.test(String(row.object_key)) ||
    cap !== reservedBytes
  ) {
    throw new DomainError(500, "UPLOAD_ROW_INVALID");
  }
  return {
    jobId: requested.jobId,
    writerId: requested.writerId,
    objectId: requested.objectId,
    originId: requested.originId,
    workspaceId: requested.workspaceId,
    membershipId: requested.membershipId,
    userId: requested.userId,
    fence,
    reservationId,
    objectKey,
    maximumBytes: reservedBytes,
  };
}

function requireCompleteJson(
  rows: Array<{ result?: unknown }>,
  objectId: string,
  sha256: string,
  bytes: bigint,
): void {
  if (
    rows.length !== 1 ||
    rows[0]?.result === null ||
    typeof rows[0]?.result !== "object"
  ) {
    throw new DomainError(500, "UPLOAD_ROW_INVALID");
  }
  const result = rows[0].result as Record<string, unknown>;
  const keys = Object.keys(result).sort();
  if (
    keys.join(",") !== "compressed_bytes,id,sha256" ||
    result.id !== objectId ||
    result.sha256 !== sha256 ||
    result.compressed_bytes !== bytes.toString(10)
  ) {
    throw new DomainError(500, "UPLOAD_ROW_INVALID");
  }
}

function requireUuid(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new DomainError(400, "UPLOAD_INPUT_INVALID");
  }
  return value;
}

function requireSha256(value: unknown): string {
  if (typeof value !== "string" || !SHA256.test(value)) {
    throw new DomainError(400, "UPLOAD_INPUT_INVALID");
  }
  return value;
}

function requireMeasuredBytes(value: unknown, cap: bigint): bigint {
  if (typeof value !== "bigint" || value < 0n || value > cap) {
    throw new DomainError(400, "UPLOAD_INPUT_INVALID");
  }
  return value;
}

function requireFence(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new DomainError(500, "UPLOAD_ROW_INVALID");
  }
  return value;
}

function requireCanonicalBigint(value: unknown): bigint {
  const text =
    typeof value === "bigint"
      ? value.toString(10)
      : typeof value === "string"
        ? value
        : "";
  if (!CANONICAL_BYTES.test(text))
    throw new DomainError(500, "UPLOAD_ROW_INVALID");
  return BigInt(text);
}

function mapStoreError(error: unknown, refused: UploadClosedError): unknown {
  if (error instanceof DomainError || error instanceof UploadClosedError)
    return error;
  const code = sqlState(error);
  if (code === "55000") return new DomainError(429, "UPLOAD_CAPACITY");
  if (code === "42501") return refused;
  if (code === "23505") return new DomainError(409, "UPLOAD_CONFLICT");
  if (code === "22023") return new DomainError(400, "UPLOAD_INPUT_INVALID");
  return new DomainError(500, "UPLOAD_STORE_FAILED");
}

function sqlState(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error))
    return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}
