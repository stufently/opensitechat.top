import type { TombstoneRecord } from "./tombstones.js";

export interface MigrationAuthorityRequest {
  readonly targetWorkspaceId: string;
  /** Measured uploaded ZIP digest and its embedded source archive object identity. */
  readonly archiveHash: string;
  readonly archiveObjectId: string;
  readonly signal?: AbortSignal;
}

/** Metadata comes from the separately enrolled source authority, never ZIP claims. */
export interface MigrationSourceProof {
  readonly retirementId: string;
  /** Source-owned completed export job/provenance identity. */
  readonly sourceArtifactId: string;
  readonly archiveObjectId: string;
  readonly archiveHash: string;
  readonly targetWorkspaceId: string;
  readonly sourceWorkspaceId: string;
  readonly sourceOriginId: string;
  readonly sourceLedgerId: string;
  readonly requiredFrom: string;
  readonly snapshotAt: string;
  readonly snapshotHead: { readonly cursor: string; readonly digest: string };
  readonly through: { readonly cursor: string; readonly digest: string };
  readonly sourceGateId: string | null;
}

export interface MigrationSourceBinding {
  readonly proof: MigrationSourceProof;
  /** All source-workspace intents, including unfinished and pre-snapshot intents.
   * The trusted provider verifies the complete ledger privately. Other workspace
   * records are never returned to the importing tenant. */
  records(): AsyncIterable<TombstoneRecord>;
  /** Rechecks actual source gate/runtime and verified source-workspace history.
   * A relevant change requires reacquisition and replay before activation.
   * Unrelated workspace ledger appends must not invalidate a scoped transfer. */
  assertCurrent(): Promise<void>;
  /** Releases only this handle; it never revokes retirement or reopens source. */
  close(): Promise<void>;
}

/** Operator-owned source enrollment is injected separately from the archive.
 * Missing authority has no fallback. Production local/remote implementations
 * belong to the subsequent transfer-authority unit. */
export interface MigrationAuthorityPort {
  acquire(input: MigrationAuthorityRequest): Promise<MigrationSourceBinding>;
}
