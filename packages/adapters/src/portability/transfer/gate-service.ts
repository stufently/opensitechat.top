import type { Pool } from "pg";
import { withTenant } from "../../../../db/src/tenant-transaction.js";
import type {
  TransferGateCoverage,
  TransferGateIntent,
  TransferGateLedgerPort,
  TransferGateReceipt,
  TransferGateRecord,
} from "../../../../domain/src/ports/transfer-gates.js";
import type {
  TombstoneCoverage,
  TombstonePort,
  TombstoneRecord,
} from "../../../../domain/src/ports/tombstones.js";
import { canonicalGateIntent } from "./gate-codec.js";

export interface TransferActor {
  workspaceId: string;
  membershipId: string;
  userId: string;
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]{0,38})$/;
const CURSOR = /^[1-9][0-9]{0,19}$/;
const STAMP6 =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/;
const UINT64_MAX = 18446744073709551615n;

const GATE_STATES = new Set([
  "preparing",
  "ready",
  "finalized",
  "canceled",
  "erased",
]);

function historyUnavailable(): never {
  throw new Error("TRANSFER_HISTORY_UNAVAILABLE");
}

function gateUnavailable(): never {
  throw new Error("TRANSFER_GATE_UNAVAILABLE");
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed)
      ) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      gateUnavailable();
    }
    gateUnavailable();
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  gateUnavailable();
}

function finiteTime(value: unknown): number {
  if (typeof value !== "string" || value.length === 0 || value.length > 40) {
    historyUnavailable();
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) historyUnavailable();
  return parsed;
}

function decimal(value: unknown): bigint {
  if (typeof value !== "string" || !DECIMAL.test(value)) historyUnavailable();
  return BigInt(value);
}

export class ProjectTransferGateService {
  constructor(
    readonly tenants: Pool,
    readonly jobs: Pool,
    readonly ledger: TransferGateLedgerPort,
    readonly options: {
      originId: string;
      ledgerId: string;
      requiredFrom: string;
      sourceJournal?: {
        port: TombstonePort;
        ledgerId: string;
        requiredFrom: string;
      };
    },
  ) {}

  async assertExport(scope: {
    workspaceId: string;
    jobId: string;
    gateId?: string;
  }): Promise<string | null> {
    if (
      !isUuid(scope.workspaceId) ||
      !isUuid(scope.jobId) ||
      (scope.gateId !== undefined && !isUuid(scope.gateId))
    ) {
      gateUnavailable();
    }
    const gate = await this.exportGate(scope.workspaceId, scope.jobId);
    if (scope.gateId !== undefined && gate !== scope.gateId) gateUnavailable();
    if (gate === null) return null;

    const before = await this.pinnedCoverage();
    const intent = await withTenant(
      this.jobs,
      scope.workspaceId,
      async (tx) => {
        const result = await tx.query(
          "SELECT public.transfer_export_binding_context($1::uuid, $2::uuid) AS intent",
          [gate, scope.jobId],
        );
        return asObject(
          result.rows[0]?.intent,
        ) as unknown as TransferGateIntent;
      },
    );
    canonicalGateIntent(intent);
    if (
      intent.action !== "bind" ||
      intent.origin_id !== this.options.originId ||
      intent.workspace_id !== scope.workspaceId ||
      intent.gate_id !== gate ||
      intent.export_job_id !== scope.jobId
    ) {
      gateUnavailable();
    }
    const wanted = canonicalGateIntent(intent);
    let matched: TransferGateRecord | undefined;
    for await (const record of this.ledger.records({
      through: before.head.cursor,
    })) {
      canonicalGateIntent(record.intent);
      if (canonicalGateIntent(record.intent) !== wanted) continue;
      if (matched) historyUnavailable();
      matched = record;
    }
    if (!matched) gateUnavailable();
    await this.assertReceipt(before, intent, matched.receipt);
    if (!(await this.applyRecord(matched))) gateUnavailable();
    const again = await this.exportGate(scope.workspaceId, scope.jobId);
    if (again !== gate) gateUnavailable();
    return gate;
  }

  async bindExport(scope: {
    workspaceId: string;
    gateId: string;
    jobId: string;
  }): Promise<void> {
    if (
      !isUuid(scope.workspaceId) ||
      !isUuid(scope.gateId) ||
      !isUuid(scope.jobId)
    )
      gateUnavailable();
    const before = await this.pinnedCoverage();
    const intent = await withTenant(
      this.jobs,
      scope.workspaceId,
      async (tx) => {
        const result = await tx.query(
          "SELECT public.transfer_export_binding_context($1::uuid, $2::uuid) AS intent",
          [scope.gateId, scope.jobId],
        );
        return asObject(
          result.rows[0]?.intent,
        ) as unknown as TransferGateIntent;
      },
    );
    canonicalGateIntent(intent);
    if (
      intent.action !== "bind" ||
      intent.origin_id !== this.options.originId ||
      intent.workspace_id !== scope.workspaceId ||
      intent.gate_id !== scope.gateId ||
      intent.export_job_id !== scope.jobId
    )
      gateUnavailable();
    const receipt = await this.ledger.appendAndSync(intent);
    await this.assertReceipt(before, intent, receipt);
    if (!(await this.applyRecord({ intent, receipt }))) gateUnavailable();
  }

  async prepare(
    actor: TransferActor,
    input: { gateId: string; targetWorkspaceId: string },
  ): Promise<{ state: string; drained: boolean }> {
    if (
      !isUuid(actor.workspaceId) ||
      !isUuid(actor.membershipId) ||
      typeof actor.userId !== "string" ||
      actor.userId.length === 0 ||
      !isUuid(input.gateId) ||
      !isUuid(input.targetWorkspaceId) ||
      actor.workspaceId === input.targetWorkspaceId
    ) {
      gateUnavailable();
    }

    const before = await this.pinnedCoverage();
    await withTenant(this.tenants, actor.workspaceId, async (tx) => {
      await tx.query(
        "SELECT public.transfer_begin($1::uuid, $2::uuid, $3::uuid, $4::text)",
        [
          input.gateId,
          input.targetWorkspaceId,
          actor.membershipId,
          actor.userId,
        ],
      );
    });

    const context = await withTenant(
      this.jobs,
      actor.workspaceId,
      async (tx) => {
        const result = await tx.query(
          "SELECT public.transfer_gate_context($1::uuid) AS context",
          [input.gateId],
        );
        return asObject(result.rows[0]?.context);
      },
    );

    const intent = this.intentFromContext(actor.workspaceId, input, context);
    canonicalGateIntent(intent);

    const receipt = await this.ledger.appendAndSync(intent);
    await this.assertReceipt(before, intent, receipt);

    return withTenant(this.jobs, actor.workspaceId, async (tx) => {
      const applied = await tx.query(
        "SELECT public.transfer_apply_evidence($1::jsonb, $2::jsonb) AS ok",
        [intent, receipt],
      );
      if (applied.rows[0]?.ok !== true) {
        return { state: "preparing", drained: false };
      }
      const ready = await tx.query(
        "SELECT public.transfer_gate_ready($1::uuid) AS ready",
        [input.gateId],
      );
      return this.readyResult(asObject(ready.rows[0]?.ready));
    });
  }

  async replay(): Promise<{ records: number }> {
    let after: string | undefined;
    let applied = 0;
    for (let pass = 1; pass <= 3; pass += 1) {
      const coverage = await this.pinnedCoverage();
      const through = coverage.head.cursor;
      for await (const record of this.ledger.records({ after, through })) {
        applied += (await this.applyRecord(record)) ? 1 : 0;
      }
      after = through;
      const again = await this.pinnedCoverage();
      if (again.head.cursor === through) {
        if (again.head.digest !== coverage.head.digest) historyUnavailable();
        return { records: applied };
      }
      if (decimal(again.head.cursor) < decimal(through)) historyUnavailable();
    }
    historyUnavailable();
  }

  private async exportGate(
    workspaceId: string,
    jobId: string,
  ): Promise<string | null> {
    return withTenant(this.jobs, workspaceId, async (tx) => {
      const result = await tx.query(
        "SELECT public.transfer_export_gate($1::uuid) AS gate",
        [jobId],
      );
      const gate: unknown = result.rows[0]?.gate;
      if (gate === null || gate === undefined) return null;
      if (!isUuid(gate)) gateUnavailable();
      return gate;
    });
  }

  private async pinnedCoverage(): Promise<TransferGateCoverage> {
    const coverage = await this.ledger.coverage();
    if (
      !isUuid(this.options.originId) ||
      !isUuid(this.options.ledgerId) ||
      coverage.origin_id !== this.options.originId ||
      coverage.ledger_id !== this.options.ledgerId ||
      !isUuid(coverage.origin_id) ||
      !isUuid(coverage.ledger_id)
    ) {
      historyUnavailable();
    }
    const retained = finiteTime(coverage.retained_from);
    const required = finiteTime(this.options.requiredFrom);
    if (retained > required || required > Date.now()) historyUnavailable();
    decimal(coverage.head.cursor);
    if (!DIGEST.test(coverage.head.digest)) historyUnavailable();
    return coverage;
  }

  private intentFromContext(
    workspaceId: string,
    input: { gateId: string; targetWorkspaceId: string },
    context: Record<string, unknown>,
  ): TransferGateIntent {
    if (
      context.gate_id !== input.gateId ||
      context.workspace_id !== workspaceId ||
      context.target_workspace_id !== input.targetWorkspaceId ||
      typeof context.state !== "string" ||
      !GATE_STATES.has(context.state) ||
      (context.state !== "preparing" && context.state !== "ready") ||
      typeof context.created_at !== "string" ||
      !STAMP6.test(context.created_at)
    ) {
      gateUnavailable();
    }
    const intent: TransferGateIntent = {
      version: 1,
      id: input.gateId,
      origin_id: this.options.originId,
      workspace_id: workspaceId,
      target_workspace_id: input.targetWorkspaceId,
      gate_id: input.gateId,
      requested_at: context.created_at,
      action: "prepare",
      export_job_id: null,
      archive_object_id: null,
      archive_hash: null,
      confirmation: null,
    };
    return intent;
  }

  private async assertReceipt(
    before: TransferGateCoverage,
    intent: TransferGateIntent,
    receipt: TransferGateReceipt,
  ): Promise<void> {
    if (
      receipt.ledger_id !== this.options.ledgerId ||
      !isUuid(receipt.ledger_id) ||
      !CURSOR.test(receipt.cursor) ||
      !DIGEST.test(receipt.digest)
    ) {
      historyUnavailable();
    }
    const pinned = BigInt(receipt.cursor);
    if (pinned < 1n || pinned > UINT64_MAX) historyUnavailable();
    const after = await this.pinnedCoverage();
    const beforeCursor = decimal(before.head.cursor);
    const afterCursor = decimal(after.head.cursor);
    if (afterCursor < beforeCursor || afterCursor < pinned)
      historyUnavailable();
    if (
      after.head.cursor === before.head.cursor &&
      after.head.digest !== before.head.digest
    ) {
      historyUnavailable();
    }
    if (
      after.head.cursor === receipt.cursor &&
      after.head.digest !== receipt.digest
    ) {
      historyUnavailable();
    }
    let found = false;
    for await (const record of this.ledger.records({
      through: after.head.cursor,
    })) {
      canonicalGateIntent(record.intent);
      if (record.receipt.cursor !== receipt.cursor) continue;
      if (
        record.receipt.digest !== receipt.digest ||
        record.receipt.ledger_id !== receipt.ledger_id ||
        canonicalGateIntent(record.intent) !== canonicalGateIntent(intent)
      ) {
        historyUnavailable();
      }
      found = true;
    }
    if (!found) historyUnavailable();
  }

  private async applyRecord(record: TransferGateRecord): Promise<boolean> {
    let intent: TransferGateIntent;
    try {
      canonicalGateIntent(record.intent);
      intent = record.intent;
    } catch {
      historyUnavailable();
    }
    if (
      (intent.action !== "prepare" &&
        intent.action !== "bind" &&
        intent.action !== "finalize" &&
        intent.action !== "cancel") ||
      intent.origin_id !== this.options.originId ||
      (intent.action === "prepare" && intent.id !== intent.gate_id) ||
      intent.version !== 1 ||
      record.receipt.ledger_id !== this.options.ledgerId ||
      !CURSOR.test(record.receipt.cursor) ||
      !DIGEST.test(record.receipt.digest)
    ) {
      historyUnavailable();
    }
    const cursor = BigInt(record.receipt.cursor);
    if (cursor < 1n || cursor > UINT64_MAX) historyUnavailable();
    if (intent.action === "finalize") await this.assertSourceJournal(intent);
    const sql =
      intent.action === "prepare"
        ? "SELECT public.transfer_apply_evidence($1::jsonb, $2::jsonb) AS ok"
        : intent.action === "bind"
          ? "SELECT public.transfer_apply_export_binding($1::jsonb, $2::jsonb) AS ok"
          : intent.action === "cancel"
            ? "SELECT public.transfer_apply_cancellation($1::jsonb, $2::jsonb) AS ok"
            : "SELECT public.transfer_apply_finalization($1::jsonb, $2::jsonb) AS ok";
    return withTenant(this.jobs, intent.workspace_id, async (tx) => {
      const applied = await tx.query(sql, [intent, record.receipt]);
      return applied.rows[0]?.ok === true;
    });
  }

  private async assertSourceJournal(intent: TransferGateIntent): Promise<void> {
    const source = this.options.sourceJournal;
    const through = intent.replay_through;
    if (
      source === undefined ||
      typeof source.port.verifyHead !== "function" ||
      through === undefined
    ) {
      historyUnavailable();
    }
    let coverage: TombstoneCoverage;
    try {
      coverage = await source.port.coverage();
    } catch {
      historyUnavailable();
    }
    if (
      !isUuid(this.options.originId) ||
      !isUuid(source.ledgerId) ||
      coverage.origin_id !== this.options.originId ||
      coverage.ledger_id !== source.ledgerId ||
      !isUuid(coverage.origin_id) ||
      !isUuid(coverage.ledger_id)
    ) {
      historyUnavailable();
    }
    const retained = finiteTime(coverage.retained_from);
    const required = finiteTime(source.requiredFrom);
    if (retained > required || required > Date.now()) historyUnavailable();
    const head = decimal(coverage.head.cursor);
    if (head > UINT64_MAX || !DIGEST.test(coverage.head.digest))
      historyUnavailable();
    if (
      !/^(0|[1-9][0-9]{0,19})$/.test(through.cursor) ||
      !DIGEST.test(through.digest)
    ) {
      historyUnavailable();
    }
    const cut = BigInt(through.cursor);
    if (cut > UINT64_MAX || cut > head) historyUnavailable();
    if (
      through.cursor === coverage.head.cursor &&
      through.digest !== coverage.head.digest
    ) {
      historyUnavailable();
    }
    try {
      await source.port.verifyHead({
        cursor: through.cursor,
        digest: through.digest,
      });
    } catch {
      historyUnavailable();
    }
    try {
      for await (const record of source.port.records({
        through: through.cursor,
      })) {
        if (this.sameWorkspaceDeletion(record, intent.workspace_id))
          historyUnavailable();
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "TRANSFER_HISTORY_UNAVAILABLE"
      )
        throw error;
      historyUnavailable();
    }
  }

  private sameWorkspaceDeletion(
    record: TombstoneRecord,
    workspaceId: string,
  ): boolean {
    const row = record?.intent;
    if (!row || row.workspace_id !== workspaceId) return false;
    const subject = row.subject;
    if (!subject || typeof subject !== "object") historyUnavailable();
    return subject.kind === "workspace";
  }

  private readyResult(value: Record<string, unknown>): {
    state: string;
    drained: boolean;
  } {
    if (
      (value.state !== "preparing" && value.state !== "ready") ||
      typeof value.drained !== "boolean"
    ) {
      gateUnavailable();
    }
    return { state: value.state, drained: value.drained };
  }
}
