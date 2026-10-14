import type { Pool } from "pg";
import { DomainError } from "../../../../contracts/src/common.js";
import { withTenant } from "../../../../db/src/tenant-transaction.js";
import type {
  TransferGateCoverage,
  TransferGateIntent,
  TransferGateReceipt,
  TransferGateRecord,
} from "../../../../domain/src/ports/transfer-gates.js";
import { canonicalGateIntent } from "./gate-codec.js";
import type { ProjectTransferGateService } from "./gate-service.js";
import type { TransferPrincipal } from "./finalizer.js";
import { FreshTransferOwnerSessions } from "./owner-session.js";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]{0,38})$/;
const CURSOR = /^[1-9][0-9]{0,19}$/;
const UINT64_MAX = 18446744073709551615n;

function denied(): DomainError {
  return new DomainError(403, "TRANSFER_DENIED");
}

function notCancelable(): DomainError {
  return new DomainError(409, "TRANSFER_NOT_CANCELABLE");
}

function unavailable(): DomainError {
  return new DomainError(503, "TRANSFER_UNAVAILABLE");
}

function pgCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function mapFailure(error: unknown): never {
  if (error instanceof DomainError) throw error;
  const code = pgCode(error);
  if (code === "42501") throw denied();
  if (code === "55000") throw notCancelable();
  throw unavailable();
}

export class ProjectTransferCancellation {
  private readonly owners: FreshTransferOwnerSessions;

  constructor(
    private readonly tenants: Pool,
    private readonly jobs: Pool,
    auth: Pool,
    private readonly gates: ProjectTransferGateService,
  ) {
    this.owners = new FreshTransferOwnerSessions(auth);
  }

  async cancel(
    principal: TransferPrincipal,
    input: { workspaceId: string; gateId: string },
  ): Promise<{ state: "canceled" }> {
    try {
      if (!UUID.test(input.gateId)) throw denied();
      return await this.owners.active(
        principal,
        input.workspaceId,
        async (owner) => {
          const intent = await this.loadIntent(
            input,
            owner.membershipId,
            principal.userId,
          );
          await owner.recheck();
          const before = await this.pinCoverage();
          const wanted = canonicalGateIntent(intent);
          let existing: TransferGateRecord | undefined;
          for await (const record of this.gates.ledger.records({
            through: before.head.cursor,
          })) {
            if (canonicalGateIntent(record.intent) !== wanted) continue;
            if (existing) throw unavailable();
            existing = record;
          }
          await owner.recheck();
          const receipt = existing
            ? existing.receipt
            : await this.gates.ledger.appendAndSync(intent);
          await this.assertMirrored(before, intent, receipt);
          const applied = await withTenant(
            this.jobs,
            input.workspaceId,
            async (tx) => {
              const result = await tx.query(
                "SELECT public.transfer_apply_cancellation($1::jsonb, $2::jsonb) AS ok",
                [intent, receipt],
              );
              return result.rows[0]?.ok === true;
            },
          );
          if (!applied) throw unavailable();
          return { state: "canceled" as const };
        },
      );
    } catch (error) {
      mapFailure(error);
    }
  }

  private async loadIntent(
    input: { workspaceId: string; gateId: string },
    membershipId: string,
    userId: string,
  ): Promise<TransferGateIntent> {
    const stored = await withTenant(
      this.tenants,
      input.workspaceId,
      async (tx) => {
        const result = await tx.query(
          "SELECT public.transfer_cancel_context($1::uuid, $2::uuid, $3::text) AS intent",
          [input.gateId, membershipId, userId],
        );
        return result.rows[0]?.intent;
      },
    );
    let intent: TransferGateIntent;
    try {
      intent = JSON.parse(
        canonicalGateIntent(stored as TransferGateIntent),
      ) as TransferGateIntent;
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw denied();
    }
    if (
      intent.action !== "cancel" ||
      intent.workspace_id !== input.workspaceId ||
      intent.gate_id !== input.gateId ||
      intent.origin_id !== this.gates.options.originId ||
      intent.archive_object_id !== null ||
      intent.archive_hash !== null ||
      intent.confirmation !== null
    ) {
      throw denied();
    }
    return intent;
  }

  private async pinCoverage(): Promise<TransferGateCoverage> {
    const coverage = await this.gates.ledger.coverage();
    const options = this.gates.options;
    if (
      !UUID.test(options.originId) ||
      !UUID.test(options.ledgerId) ||
      coverage.origin_id !== options.originId ||
      coverage.ledger_id !== options.ledgerId ||
      !UUID.test(coverage.origin_id) ||
      !UUID.test(coverage.ledger_id)
    ) {
      throw unavailable();
    }
    const retained = Date.parse(coverage.retained_from);
    const required = Date.parse(options.requiredFrom);
    if (
      !Number.isFinite(retained) ||
      !Number.isFinite(required) ||
      retained > required ||
      required > Date.now()
    ) {
      throw unavailable();
    }
    if (
      !DECIMAL.test(coverage.head.cursor) ||
      !DIGEST.test(coverage.head.digest)
    ) {
      throw unavailable();
    }
    if (BigInt(coverage.head.cursor) > UINT64_MAX) throw unavailable();
    return coverage;
  }

  private async assertMirrored(
    before: TransferGateCoverage,
    intent: TransferGateIntent,
    receipt: TransferGateReceipt,
  ): Promise<void> {
    if (
      receipt.ledger_id !== this.gates.options.ledgerId ||
      !UUID.test(receipt.ledger_id) ||
      !CURSOR.test(receipt.cursor) ||
      !DIGEST.test(receipt.digest)
    ) {
      throw unavailable();
    }
    const pinned = BigInt(receipt.cursor);
    if (pinned < 1n || pinned > UINT64_MAX) throw unavailable();
    const after = await this.pinCoverage();
    const beforeCursor = BigInt(before.head.cursor);
    const afterCursor = BigInt(after.head.cursor);
    if (afterCursor < beforeCursor || afterCursor < pinned) throw unavailable();
    if (
      after.head.cursor === before.head.cursor &&
      after.head.digest !== before.head.digest
    ) {
      throw unavailable();
    }
    if (
      after.head.cursor === receipt.cursor &&
      after.head.digest !== receipt.digest
    ) {
      throw unavailable();
    }
    const wanted = canonicalGateIntent(intent);
    let found = false;
    for await (const record of this.gates.ledger.records({
      through: receipt.cursor,
    })) {
      if (record.receipt.cursor !== receipt.cursor) continue;
      if (
        record.receipt.digest !== receipt.digest ||
        record.receipt.ledger_id !== receipt.ledger_id ||
        canonicalGateIntent(record.intent) !== wanted
      ) {
        throw unavailable();
      }
      found = true;
    }
    if (!found) throw unavailable();
  }
}
