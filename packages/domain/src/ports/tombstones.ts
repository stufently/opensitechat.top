export type TombstoneIntent = {
  version: 1;
  id: string;
  origin_id: string;
  workspace_id: string;
  requested_at: string;
  subject:
    | { kind: "workspace" }
    | { kind: "visitor"; visitor_id: string }
    | {
        kind: "range";
        conversation_id: string;
        cutoff: string;
        through_seq: string;
      };
  command_key_id: string;
  deleted_command_hashes: string[];
};

export type TombstoneReceipt = {
  ledger_id: string;
  cursor: string;
  digest: string;
};

export type TombstoneRecord = {
  intent: TombstoneIntent;
  receipt: TombstoneReceipt;
};

export type TombstoneCoverage = {
  ledger_id: string;
  origin_id: string;
  retained_from: string;
  head: { cursor: string; digest: string };
};

export interface TombstonePort {
  /** Optional historical pin verification; transfer finalization requires it. */
  verifyHead?(input: {
    cursor: string;
    digest: string;
    signal?: AbortSignal;
  }): Promise<void>;
  appendAndSync(
    intent: TombstoneIntent,
    options?: { signal?: AbortSignal },
  ): Promise<TombstoneReceipt>;
  coverage(options?: { signal?: AbortSignal }): Promise<TombstoneCoverage>;
  records(input: {
    after?: string;
    through: string;
    signal?: AbortSignal;
  }): AsyncIterable<TombstoneRecord>;
}

export type ReplayInput = {
  expectedLedgerId: string;
  expectedOriginId: string;
  requiredFrom: string;
  through: { cursor: string; digest: string };
  signal?: AbortSignal;
};

export type ReplayReceipt = {
  ledger_id: string;
  origin_id: string;
  cursor: string;
  digest: string;
  completed_at: string;
  pending_jobs: 0;
};
