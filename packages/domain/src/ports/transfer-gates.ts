/** Independent operator-owned transfer evidence, never a deletion-journal event. */
export interface TransferGateIntent {
  readonly version: 1;
  readonly id: string;
  readonly origin_id: string;
  readonly workspace_id: string;
  readonly target_workspace_id: string;
  readonly gate_id: string;
  readonly requested_at: string;
  readonly action: "prepare" | "bind" | "finalize" | "cancel";
  readonly export_job_id: string | null;
  readonly archive_object_id: string | null;
  readonly archive_hash: string | null;
  readonly confirmation: "local_verified" | "owner_attested_remote" | null;
  /** Required only for finalize; codec rejects this field on other actions. */
  readonly replay_through?: {
    readonly cursor: string;
    readonly digest: string;
  };
}
export type TransferGateReceipt = {
  ledger_id: string;
  cursor: string;
  digest: string;
};
export type TransferGateCoverage = {
  ledger_id: string;
  origin_id: string;
  retained_from: string;
  head: { cursor: string; digest: string };
};
export type TransferGateRecord = {
  intent: TransferGateIntent;
  receipt: TransferGateReceipt;
};
export interface TransferGateLedgerPort {
  appendAndSync(
    intent: TransferGateIntent,
    options?: { signal?: AbortSignal },
  ): Promise<TransferGateReceipt>;
  coverage(options?: { signal?: AbortSignal }): Promise<TransferGateCoverage>;
  records(input: {
    after?: string;
    through: string;
    signal?: AbortSignal;
  }): AsyncIterable<TransferGateRecord>;
}
