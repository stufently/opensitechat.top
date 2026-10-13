// Eventual path: packages/domain/src/ports/portability-quota.ts
// Task14 calls this port. TenantTx is not redefined here.
import type { TenantTx } from "../../../db/src/tenant-transaction.js";

/** Canonical base-10 integer text. No sign, no leading zero except "0". */
export type CanonicalBytes = string;

export type DialogMonthCount = {
  /** Gregorian UTC month, YYYY-MM, years 0000 through 9999. */
  readonly month: string;
  /** Conversations whose original created_at falls in that UTC month. */
  readonly count: number;
};

export type PortabilityMeasure = {
  readonly sites: number;
  readonly invitations: number;
  readonly temporaryBytes: CanonicalBytes;
  readonly materializedBytes: CanonicalBytes;
};

/** Upload and export do not admit knowledge or dialog dimensions. */
export type UploadExportQuotaInput = PortabilityMeasure & {
  readonly kind: "upload" | "export";
};

/**
 * Import measures are validated archive facts.
 * dialogsByUtcMonth counts original conversation.created_at UTC months.
 * Only the current UTC month competes with the free 500 cap.
 */
export type ImportQuotaInput = PortabilityMeasure & {
  readonly kind: "import";
  readonly knowledgeSources: number;
  readonly knowledgeChunks: number;
  readonly dialogsByUtcMonth: readonly DialogMonthCount[];
};

export type PortabilityQuotaInput = UploadExportQuotaInput | ImportQuotaInput;

export type PortabilityReserveInput = PortabilityQuotaInput & {
  readonly jobId: string;
  /** Null until the server measures the archive. */
  readonly archiveHash: string | null;
};

export type PortabilityPreview = {
  readonly allowed: boolean;
  readonly violations: readonly string[];
};

export interface PortabilityQuotaPort {
  preview(
    tx: TenantTx,
    input: PortabilityQuotaInput,
  ): Promise<PortabilityPreview>;
  reserve(
    tx: TenantTx,
    input: PortabilityReserveInput,
  ): Promise<{ id: string }>;
  /**
   * Upload/export temporary spool. Grants min(requested, workspace room, global room).
   * SaaS workspace room is the cloud temporary cap. Self-hosted has no workspace
   * temporary cap. A zero grant is a 429 from the adapter, with no reservation row.
   */
  reserveTemporaryUpTo(
    tx: TenantTx,
    input: {
      jobId: string;
      kind: "upload" | "export";
      archiveHash: string | null;
      maximumBytes: string;
    },
  ): Promise<{ id: string; reservedBytes: string }>;
  bindArchive(
    tx: TenantTx,
    input: { reservationId: string; jobId: string; archiveHash: string },
  ): Promise<void>;
  commit(
    tx: TenantTx,
    input: { reservationId: string; jobId: string; actualBytes: string },
  ): Promise<void>;
  release(
    tx: TenantTx,
    input: { reservationId: string; jobId: string },
  ): Promise<void>;
}
