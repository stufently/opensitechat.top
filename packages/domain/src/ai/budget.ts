import { createHash, randomUUID } from "node:crypto";
import type { TenantTx } from "../../../db/src/tenant-transaction.js";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import { audit } from "../workspaces/service.js";
import {
  micros,
  estimateCost,
  actualCost,
  validatePriceSnapshot,
  type PriceSnapshot,
  type UsageEstimate,
  type ActualUsage,
} from "./pricing.js";
export type Funding = "byok" | "selfhosted" | "platform";
export type AccountSelector = { siteId: string; funding: Funding; at?: Date };
export type AccountSummary = {
  account_id: string;
  scope: string;
  funding: Funding;
  limit_micros: string;
  reserved_micros: string;
  spent_micros: string;
  period_start: Date | null;
  period_end: Date | null;
};
export type Reservation = {
  run_id: string;
  state: "reserved" | "unknown" | "settled" | "released";
  upper_cost_micros: string;
  price: PriceSnapshot;
  accounts: { account_id: string; reserved_micros: string }[];
};
export type PolicyProjection = {
  id: string;
  site_id: string | null;
  funding: Funding;
  daily_limit_micros: string;
  monthly_limit_micros: string;
  version: number;
};
export type LockedUsageContext = {
  readonly tx: TenantTx;
  readonly accounts: readonly any[];
  readonly xid: string;
};
const contexts = new WeakSet<object>(),
  discoveries = new WeakMap<
    TenantTx,
    {
      xid: string;
      siteId: string;
      funding: Funding;
      account_ids: string[];
      policy_version: string;
    }
  >();
function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    );
  return value;
}
const hash = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
function uuid(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  )
    throw new DomainError(422, "INVALID_ID");
}
function funding(value: unknown): asserts value is Funding {
  if (!["byok", "selfhosted", "platform"].includes(value as string))
    throw new DomainError(422, "INVALID_FUNDING");
}

export type AnonymousReconciliation =
  | { kind: "settle"; actual: ActualUsage }
  | { kind: "release"; proof: "NOT_STARTED" | "PROVIDER_CONFIRMED_ZERO" }
  | { kind: "used"; acknowledge: true };

function anonymousPrice(price: unknown): PriceSnapshot | null {
  if (!price || typeof price !== "object" || Array.isArray(price)) return null;
  const p = price as Record<string, unknown>;
  const rates = [
    "input_micros_per_million",
    "output_micros_per_million",
    "reasoning_micros_per_million",
  ] as const;
  const maxes = [
    "max_input_tokens",
    "max_output_tokens",
    "max_reasoning_tokens",
    "max_attempts",
  ] as const;
  if (
    [...rates, ...maxes].some((key) => p[key] === undefined || p[key] === null)
  )
    return null;
  const rate = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0
      ? String(value)
      : typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value)
        ? value
        : null;
  const parsed = rates.map((key) => rate(p[key]));
  if (parsed.some((value) => value === null)) return null;
  if (
    maxes.some(
      (key) =>
        typeof p[key] !== "number" || !Number.isSafeInteger(p[key] as number),
    )
  )
    return null;
  try {
    return validatePriceSnapshot({
      provider: "anonymous",
      model: "anonymous",
      version: "anonymous",
      currency: "USD",
      input_micros_per_million: parsed[0] as string,
      output_micros_per_million: parsed[1] as string,
      reasoning_micros_per_million: parsed[2] as string,
      max_input_tokens: p.max_input_tokens as number,
      max_output_tokens: p.max_output_tokens as number,
      max_reasoning_tokens: p.max_reasoning_tokens as number,
      max_attempts: p.max_attempts as number,
      usage_lookup: false,
    });
  } catch {
    return null;
  }
}
async function workspace(tx: TenantTx, admission = true) {
  const row = (
    await tx.query("SELECT lifecycle FROM workspaces WHERE id=$1 FOR UPDATE", [
      tx.workspaceId,
    ])
  ).rows[0];
  if (!row || (admission && row.lifecycle !== "active"))
    throw new DomainError(404, "NOT_FOUND");
}
async function xid(tx: TenantTx) {
  return (await tx.query("SELECT pg_current_xact_id()::text id")).rows[0]
    .id as string;
}
async function member(tx: TenantTx, actor: Member, role: "admin" | "owner") {
  if (actor.workspaceId !== tx.workspaceId)
    throw new DomainError(404, "NOT_FOUND");
  const m = (
    await tx.query(
      "SELECT role FROM memberships WHERE id=$1 AND user_id=$2 AND state='active' FOR UPDATE",
      [actor.membershipId, actor.userId],
    )
  ).rows[0];
  if (!m) throw new DomainError(404, "NOT_FOUND");
  const current = { ...actor, role: m.role } as Member;
  requireRole(current, role);
  return current;
}
export class UsageBudgetService {
  async configureLocalPolicy(
    tx: TenantTx,
    actor: Member,
    siteId: string | null,
    input: {
      funding: "byok" | "selfhosted";
      daily_limit_micros: string;
      monthly_limit_micros: string;
      expected_version: number;
    },
  ): Promise<PolicyProjection> {
    if (!input || !["byok", "selfhosted"].includes(input.funding))
      throw new DomainError(403, "PLATFORM_FINANCE_REQUIRED");
    const day = micros(input.daily_limit_micros),
      month = micros(input.monthly_limit_micros);
    if (
      !Number.isSafeInteger(input.expected_version) ||
      input.expected_version < 0
    )
      throw new DomainError(422, "INVALID_VERSION");
    if (siteId !== null) uuid(siteId);
    await workspace(tx);
    if (
      siteId !== null &&
      !(
        await tx.query("SELECT id FROM sites WHERE id=$1 AND state='active'", [
          siteId,
        ])
      ).rows.length
    )
      throw new DomainError(404, "NOT_FOUND");
    const old = (
      await tx.query(
        "SELECT * FROM ai_budget_policies WHERE site_id IS NOT DISTINCT FROM $1 AND funding=$2",
        [siteId, input.funding],
      )
    ).rows[0];
    if ((old?.version ?? 0) !== input.expected_version)
      throw new DomainError(409, "VERSION_CONFLICT");
    // Existing buckets retain their own immutable ceiling. New policy applies to future buckets;
    // tightening current buckets is allowed only while no holds/spend exceed the requested ceiling.
    if (old) {
      const accounts = (
        await tx.query(
          "SELECT * FROM budget_accounts WHERE policy_id=$1 AND period_end>now()ORDER BY id FOR UPDATE",
          [old.id],
        )
      ).rows;
      if (
        accounts.some(
          (a) =>
            BigInt(a.reserved_micros) + BigInt(a.spent_micros) >
            (a.scope === "day" ? day : month),
        )
      )
        throw new DomainError(409, "BUDGET_BELOW_COMMITTED_USAGE");
      for (const a of accounts)
        await tx.query(
          "UPDATE budget_accounts SET limit_micros=$2 WHERE id=$1",
          [a.id, a.scope === "day" ? day.toString() : month.toString()],
        );
    }
    const current = await member(tx, actor, "admin");
    const row = old
      ? (
          await tx.query(
            "UPDATE ai_budget_policies SET daily_limit_micros=$2,monthly_limit_micros=$3,version=version+1 WHERE id=$1 RETURNING *",
            [old.id, day.toString(), month.toString()],
          )
        ).rows[0]
      : (
          await tx.query(
            "INSERT INTO ai_budget_policies(workspace_id,site_id,funding,daily_limit_micros,monthly_limit_micros)VALUES($1,$2,$3,$4,$5)RETURNING *",
            [
              tx.workspaceId,
              siteId,
              input.funding,
              day.toString(),
              month.toString(),
            ],
          )
        ).rows[0];
    await audit(tx, current, "ai.budget.configured", row.id);
    return {
      id: row.id,
      site_id: row.site_id,
      funding: row.funding,
      daily_limit_micros: row.daily_limit_micros,
      monthly_limit_micros: row.monthly_limit_micros,
      version: row.version,
    };
  }
  private async policies(tx: TenantTx, siteId: string, mode: Funding) {
    return (
      await tx.query(
        "SELECT * FROM ai_budget_policies WHERE funding=$1 AND (site_id IS NULL OR site_id=$2)ORDER BY id",
        [mode, siteId],
      )
    ).rows;
  }
  async discoverAccounts(
    tx: TenantTx,
    selector: AccountSelector,
  ): Promise<{ account_ids: string[]; policy_version: string }> {
    uuid(selector.siteId);
    funding(selector.funding);
    const at = selector.at ?? new Date();
    if (!(at instanceof Date) || !Number.isFinite(at.getTime()))
      throw new DomainError(422, "INVALID_DATE");
    await workspace(tx);
    if (
      !(
        await tx.query("SELECT id FROM sites WHERE id=$1 AND state='active'", [
          selector.siteId,
        ])
      ).rows.length
    )
      throw new DomainError(404, "NOT_FOUND");
    const policies = await this.policies(tx, selector.siteId, selector.funding);
    if (!policies.some((p) => p.site_id === null))
      throw new DomainError(409, "AI_BUDGET_UNCONFIGURED");
    for (const p of policies)
      for (const scope of ["day", "month"]) {
        const start =
            scope === "day"
              ? new Date(
                  Date.UTC(
                    at.getUTCFullYear(),
                    at.getUTCMonth(),
                    at.getUTCDate(),
                  ),
                )
              : new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)),
          end =
            scope === "day"
              ? new Date(start.getTime() + 86400000)
              : new Date(
                  Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1),
                );
        const exists = (
          await tx.query(
            "SELECT id FROM budget_accounts WHERE policy_id=$1 AND scope=$2 AND period_start=$3",
            [p.id, scope, start],
          )
        ).rows[0];
        if (!exists) {
          if (selector.funding === "platform") {
            await tx.query("SELECT ensure_ai_platform_bucket($1,$2,$3)", [
              p.id,
              scope,
              at,
            ]);
            continue;
          }
          await tx.query(
            "INSERT INTO budget_accounts(workspace_id,site_id,policy_id,funding,scope,limit_micros,period_start,period_end)VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
            [
              tx.workspaceId,
              p.site_id,
              p.id,
              p.funding,
              scope,
              scope === "day" ? p.daily_limit_micros : p.monthly_limit_micros,
              start,
              end,
            ],
          );
        }
      }
    const rows = (
      await tx.query(
        "SELECT id,scope FROM budget_accounts WHERE funding=$1 AND (site_id IS NULL OR site_id=$2)AND ((scope IN('day','month') AND period_start<=$3 AND period_end>$3)OR scope IN('prepaid','trial'))ORDER BY id",
        [selector.funding, selector.siteId, at],
      )
    ).rows;
    if (
      selector.funding === "platform" &&
      !rows.some((a) => ["prepaid", "trial"].includes(a.scope))
    )
      throw new DomainError(409, "PLATFORM_ACCOUNTS_UNPROVISIONED");
    const result = {
      account_ids: rows.map((r) => r.id as string),
      policy_version: hash(policies.map((p) => [p.id, p.version])),
    };
    discoveries.set(tx, {
      ...result,
      xid: await xid(tx),
      siteId: selector.siteId,
      funding: selector.funding,
    });
    return result;
  }
  async lockUsageAccounts(
    tx: TenantTx,
    accountIds: readonly string[],
  ): Promise<LockedUsageContext> {
    if (!Array.isArray(accountIds) || accountIds.length > 20)
      throw new DomainError(422, "INVALID_ACCOUNTS");
    accountIds.forEach(uuid);
    const ids = [...new Set(accountIds.map((x) => x.toLowerCase()))].sort();
    await workspace(tx, false);
    const rows = (
      await tx.query(
        "SELECT * FROM budget_accounts WHERE id=ANY($1::uuid[])ORDER BY id FOR UPDATE",
        [ids],
      )
    ).rows;
    if (rows.length !== ids.length) throw new DomainError(404, "NOT_FOUND");
    const ctx = Object.freeze({
      tx,
      accounts: Object.freeze(rows.map((row) => Object.freeze(row))),
      xid: await xid(tx),
    });
    contexts.add(ctx);
    return ctx;
  }
  private async validate(ctx: LockedUsageContext) {
    if (!contexts.has(ctx) || (await xid(ctx.tx)) !== ctx.xid)
      throw new DomainError(409, "USAGE_LOCK_CONTEXT_EXPIRED");
  }
  async reservationAccounts(tx: TenantTx, runId: string): Promise<string[]> {
    uuid(runId);
    return (
      await tx.query(
        "SELECT account_id FROM ai_usage_reservation_accounts WHERE run_id=$1 ORDER BY account_id",
        [runId],
      )
    ).rows.map((r) => r.account_id);
  }
  private async reservation(ctx: LockedUsageContext, runId: string) {
    await this.validate(ctx);
    uuid(runId);
    const row = (
      await ctx.tx.query(
        "SELECT r.*,p.snapshot FROM ai_usage_reservations r JOIN ai_price_snapshots p ON p.id=r.price_id AND p.workspace_id=r.workspace_id WHERE r.run_id=$1 FOR UPDATE OF r",
        [runId],
      )
    ).rows[0];
    if (!row) throw new DomainError(404, "NOT_FOUND");
    const ids = await this.reservationAccounts(ctx.tx, runId);
    if (hash(ids) !== hash(ctx.accounts.map((a) => a.id)))
      throw new DomainError(409, "USAGE_ACCOUNT_SET_CHANGED");
    return row;
  }
  private project(row: any, accounts: readonly any[]): Reservation {
    return {
      run_id: row.run_id,
      state: row.state,
      upper_cost_micros: row.upper_cost_micros,
      price: row.snapshot,
      accounts: accounts.map((a) => ({
        account_id: a.id,
        reserved_micros: row.upper_cost_micros,
      })),
    };
  }
  async reserveUsage(
    ctx: LockedUsageContext,
    runId: string,
    estimate: UsageEstimate,
    selection: { siteId: string; funding: Funding; policy_version: string },
  ): Promise<Reservation> {
    await this.validate(ctx);
    uuid(runId);
    const price = validatePriceSnapshot(estimate.price),
      upper = estimateCost(estimate),
      normalized = {
        price,
        input_tokens: estimate.input_tokens,
        output_tokens: estimate.output_tokens,
        reasoning_tokens: estimate.reasoning_tokens,
        attempts: estimate.attempts,
      };
    const tx = ctx.tx;
    const previous = (
      await tx.query(
        "SELECT r.*,p.snapshot FROM ai_usage_reservations r JOIN ai_price_snapshots p ON p.id=r.price_id AND p.workspace_id=r.workspace_id WHERE r.run_id=$1",
        [runId],
      )
    ).rows[0];
    if (previous) {
      if (
        hash(previous.estimate) !== hash(normalized) ||
        previous.site_id !== selection.siteId ||
        previous.funding !== selection.funding ||
        hash(await this.reservationAccounts(tx, runId)) !==
          hash(ctx.accounts.map((a) => a.id))
      )
        throw new DomainError(409, "USAGE_RESERVATION_CONFLICT");
      return this.project(previous, ctx.accounts);
    }
    const discovery = discoveries.get(tx);
    if (
      !discovery ||
      discovery.xid !== ctx.xid ||
      discovery.siteId !== selection.siteId ||
      discovery.funding !== selection.funding ||
      discovery.policy_version !== selection.policy_version ||
      hash(discovery.account_ids) !== hash(ctx.accounts.map((a) => a.id)) ||
      selection.policy_version !==
        hash(
          (await this.policies(tx, selection.siteId, selection.funding)).map(
            (p) => [p.id, p.version],
          ),
        )
    )
      throw new DomainError(409, "USAGE_ACCOUNT_SET_CHANGED");
    const run = (
      await tx.query("SELECT site_id,provider FROM ai_runs WHERE id=$1", [
        runId,
      ])
    ).rows[0];
    if (
      !run ||
      run.site_id !== selection.siteId ||
      run.provider !== price.provider
    )
      throw new DomainError(409, "USAGE_RUN_MISMATCH");
    if (
      Number(
        (
          await tx.query(
            "SELECT ((SELECT count(*) FROM ai_usage_reservations WHERE state IN('reserved','unknown'))+(SELECT count(*) FROM privacy_financial_records WHERE state IN('reserved','unknown')))::int n",
          )
        ).rows[0].n,
      ) >= 5
    )
      throw new DomainError(429, "AI_USAGE_PENDING_LIMIT");
    const balances = (
      await tx.query(
        "SELECT * FROM budget_accounts WHERE id=ANY($1::uuid[])ORDER BY id",
        [ctx.accounts.map((a) => a.id)],
      )
    ).rows;
    if (
      balances.some(
        (a) =>
          a.funding !== selection.funding ||
          BigInt(a.reserved_micros) + BigInt(a.spent_micros) + BigInt(upper) >
            BigInt(a.limit_micros),
      )
    )
      throw new DomainError(409, "AI_BUDGET_EXCEEDED");
    let snapshot = (
      await tx.query(
        "SELECT * FROM ai_price_snapshots WHERE provider=$1 AND model=$2 AND price_version=$3",
        [price.provider, price.model, price.version],
      )
    ).rows[0];
    if (
      snapshot &&
      hash(validatePriceSnapshot(snapshot.snapshot)) !== hash(price)
    )
      throw new DomainError(409, "PRICE_VERSION_CONFLICT");
    if (!snapshot)
      snapshot = (
        await tx.query(
          "INSERT INTO ai_price_snapshots(workspace_id,provider,model,price_version,snapshot)VALUES($1,$2,$3,$4,$5)RETURNING *",
          [tx.workspaceId, price.provider, price.model, price.version, price],
        )
      ).rows[0];
    const row = (
      await tx.query(
        "INSERT INTO ai_usage_reservations(run_id,workspace_id,site_id,funding,price_id,upper_cost_micros,estimate)VALUES($1,$2,$3,$4,$5,$6,$7)RETURNING *",
        [
          runId,
          tx.workspaceId,
          selection.siteId,
          selection.funding,
          snapshot.id,
          upper,
          normalized,
        ],
      )
    ).rows[0];
    row.snapshot = price;
    for (const a of ctx.accounts) {
      await tx.query(
        "UPDATE budget_accounts SET reserved_micros=reserved_micros+$2 WHERE id=$1",
        [a.id, upper],
      );
      await tx.query(
        "INSERT INTO ai_usage_reservation_accounts(workspace_id,run_id,account_id,amount_micros)VALUES($1,$2,$3,$4)",
        [tx.workspaceId, runId, a.id, upper],
      );
      await this.ledger(ctx, row, a.id, "reserve", upper, upper, "0");
    }
    return this.project(row, ctx.accounts);
  }
  private async ledger(
    ctx: LockedUsageContext,
    row: any,
    id: string,
    kind: string,
    amount: string,
    reserved: string,
    spent: string,
    external?: string,
  ) {
    await ctx.tx.query(
      "INSERT INTO usage_ledger(workspace_id,run_id,account_id,kind,amount_micros,reserved_delta,spent_delta,price_version,external_usage_id)VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [
        ctx.tx.workspaceId,
        row.run_id,
        id,
        kind,
        amount,
        reserved,
        spent,
        row.snapshot.version,
        external ?? null,
      ],
    );
  }
  async settleUsage(
    ctx: LockedUsageContext,
    runId: string,
    actual: ActualUsage,
  ): Promise<void> {
    const row = await this.reservation(ctx, runId),
      cost = actualCost(row.snapshot, actual),
      normalized = {
        input_tokens: actual.input_tokens,
        output_tokens: actual.output_tokens,
        reasoning_tokens: actual.reasoning_tokens,
        attempts: actual.attempts,
        ...(actual.external_usage_id
          ? { external_usage_id: actual.external_usage_id }
          : {}),
      };
    if (row.state === "settled") {
      if (hash(row.actual) !== hash(normalized))
        throw new DomainError(409, "USAGE_RESERVATION_CONFLICT");
      return;
    }
    if (row.state === "released")
      throw new DomainError(409, "USAGE_RESERVATION_CONFLICT");
    if (BigInt(cost) > BigInt(row.upper_cost_micros))
      throw new DomainError(409, "USAGE_BOUND_EXCEEDED");
    for (const a of ctx.accounts) {
      await ctx.tx.query(
        "UPDATE budget_accounts SET reserved_micros=reserved_micros-$2,spent_micros=spent_micros+$3 WHERE id=$1",
        [a.id, row.upper_cost_micros, cost],
      );
      await this.ledger(
        ctx,
        row,
        a.id,
        "settle",
        cost,
        (-BigInt(row.upper_cost_micros)).toString(),
        cost,
        actual.external_usage_id,
      );
    }
    await ctx.tx.query(
      "UPDATE ai_usage_reservations SET state='settled',actual=$2,finished_at=now()WHERE run_id=$1",
      [runId, normalized],
    );
    await ctx.tx.query(
      "DELETE FROM scheduler_due WHERE kind LIKE 'ai.usage.%'AND ref_id=$1",
      [runId],
    );
  }
  async releaseUsage(
    ctx: LockedUsageContext,
    runId: string,
    proof: "NOT_STARTED" | "PROVIDER_CONFIRMED_ZERO",
  ): Promise<void> {
    if (!["NOT_STARTED", "PROVIDER_CONFIRMED_ZERO"].includes(proof))
      throw new DomainError(422, "USAGE_ZERO_PROOF_REQUIRED");
    const row = await this.reservation(ctx, runId);
    if (row.state === "released") {
      if (row.release_proof !== proof)
        throw new DomainError(409, "USAGE_RESERVATION_CONFLICT");
      return;
    }
    if (
      row.state === "settled" ||
      (row.state === "unknown" && proof === "NOT_STARTED")
    )
      throw new DomainError(409, "USAGE_RESERVATION_CONFLICT");
    for (const a of ctx.accounts) {
      await ctx.tx.query(
        "UPDATE budget_accounts SET reserved_micros=reserved_micros-$2 WHERE id=$1",
        [a.id, row.upper_cost_micros],
      );
      await this.ledger(
        ctx,
        row,
        a.id,
        "release",
        row.upper_cost_micros,
        (-BigInt(row.upper_cost_micros)).toString(),
        "0",
      );
    }
    await ctx.tx.query(
      "UPDATE ai_usage_reservations SET state='released',release_proof=$2,finished_at=now()WHERE run_id=$1",
      [runId, proof],
    );
    await ctx.tx.query(
      "DELETE FROM scheduler_due WHERE kind LIKE 'ai.usage.%'AND ref_id=$1",
      [runId],
    );
  }
  async markUsageUnknown(
    ctx: LockedUsageContext,
    runId: string,
    reason: "TIMEOUT" | "ABORTED" | "PROVIDER_FAILED" | "USAGE_BOUND_EXCEEDED",
  ): Promise<void> {
    if (
      ![
        "TIMEOUT",
        "ABORTED",
        "PROVIDER_FAILED",
        "USAGE_BOUND_EXCEEDED",
      ].includes(reason)
    )
      throw new DomainError(422, "INVALID_USAGE_REASON");
    const row = await this.reservation(ctx, runId);
    if (row.state !== "reserved") return;
    await ctx.tx.query(
      "UPDATE ai_usage_reservations SET state='unknown',unknown_reason=$2,unknown_at=now()WHERE run_id=$1",
      [runId, reason],
    );
    if (row.funding === "platform" && !row.snapshot.usage_lookup)
      for (const [kind, hours] of [
        ["ai.usage.incident", 1],
        ["ai.usage.support", 24],
      ] as const)
        await ctx.tx.query(
          "INSERT INTO scheduler_due(workspace_id,kind,ref_id,due_at)VALUES($1,$2,$3,now()+$4*interval'1 hour')ON CONFLICT DO NOTHING",
          [ctx.tx.workspaceId, kind, runId, hours],
        );
  }
  async resolveLocalUnknown(
    ctx: LockedUsageContext,
    actor: Member,
    runId: string,
    input: {
      actual: ActualUsage | null;
      proof:
        | "PROVIDER_USAGE"
        | "CONFIRMED_ZERO"
        | "ACKNOWLEDGED_DUPLICATE_COST_RISK";
      reason: string;
      acknowledge_duplicate_cost_risk: true;
    },
  ): Promise<void> {
    await this.validate(ctx);
    if (input?.acknowledge_duplicate_cost_risk !== true)
      throw new DomainError(422, "UNKNOWN_RESOLUTION_ACK_REQUIRED");
    if (
      typeof input.reason !== "string" ||
      input.reason.trim().length < 1 ||
      input.reason.length > 1000 ||
      ![
        "PROVIDER_USAGE",
        "CONFIRMED_ZERO",
        "ACKNOWLEDGED_DUPLICATE_COST_RISK",
      ].includes(input.proof)
    )
      throw new DomainError(422, "INVALID_USAGE_RESOLUTION");
    if (ctx.accounts.some((a) => a.funding === "platform"))
      throw new DomainError(403, "PLATFORM_FINANCE_REQUIRED");
    if (
      (
        await ctx.tx.query("SELECT lifecycle FROM workspaces WHERE id=$1", [
          ctx.tx.workspaceId,
        ])
      ).rows[0]?.lifecycle !== "active"
    )
      throw new DomainError(404, "NOT_FOUND");
    const current = await member(ctx.tx, actor, "owner");
    const row = await this.reservation(ctx, runId);
    if (row.state !== "unknown") {
      const recorded = (
        await ctx.tx.query(
          "SELECT safe_metadata FROM audit_events WHERE resource_id=$1 AND action=$2",
          [runId, `ai.usage.resolved.${input.proof.toLowerCase()}`],
        )
      ).rows[0];
      if (
        recorded?.safe_metadata.reason === input.reason &&
        (input.actual === null
          ? row.state === "released" && row.release_proof === input.proof
          : row.state === "settled" && hash(row.actual) === hash(input.actual))
      )
        return;
      throw new DomainError(409, "USAGE_RESERVATION_CONFLICT");
    }
    if (input.actual !== null) {
      if (input.proof !== "PROVIDER_USAGE")
        throw new DomainError(422, "INVALID_USAGE_RESOLUTION");
      await this.settleUsage(ctx, runId, input.actual);
    } else {
      if (input.proof === "PROVIDER_USAGE")
        throw new DomainError(422, "INVALID_USAGE_RESOLUTION");
      await this.releaseUsage(ctx, runId, "PROVIDER_CONFIRMED_ZERO");
      await ctx.tx.query(
        "UPDATE ai_usage_reservations SET release_proof=$2 WHERE run_id=$1",
        [runId, input.proof],
      );
    }
    await ctx.tx.query(
      "INSERT INTO audit_events(workspace_id,actor_ref,action,resource_id,safe_metadata)VALUES($1,$2,$3,$4,$5)",
      [
        ctx.tx.workspaceId,
        { user_id: current.userId, membership_id: current.membershipId },
        `ai.usage.resolved.${input.proof.toLowerCase()}`,
        runId,
        {
          proof: input.proof,
          reason: input.reason,
          acknowledge_duplicate_cost_risk: true,
        },
      ],
    );
  }
  async escalateUnknown(
    ctx: LockedUsageContext,
    runId: string,
  ): Promise<{ incident_due: boolean; support_due: boolean }> {
    const row = await this.reservation(ctx, runId),
      result = { incident_due: false, support_due: false };
    if (
      row.state !== "unknown" ||
      row.funding !== "platform" ||
      row.snapshot.usage_lookup
    )
      return result;
    const elapsed = Date.now() - new Date(row.unknown_at).getTime();
    for (const [kind, hours, field] of [
      ["incident", 1, "incident_due"],
      ["support", 24, "support_due"],
    ] as const) {
      if (elapsed < hours * 3600000) continue;
      result[field] = true;
      await ctx.tx.query(
        "INSERT INTO outbox_events(id,workspace_id,aggregate_id,event_type,dedupe_key,payload)VALUES($1,$2,$3,$4,$5,$6)ON CONFLICT(workspace_id,dedupe_key)DO NOTHING",
        [
          randomUUID(),
          ctx.tx.workspaceId,
          runId,
          `ai.usage.${kind}`,
          `ai.usage.${kind}:${runId}`,
          { run_id: runId },
        ],
      );
      await ctx.tx.query(
        "DELETE FROM scheduler_due WHERE kind=$1 AND ref_id=$2",
        [`ai.usage.${kind}`, runId],
      );
    }
    return result;
  }
  async summary(
    tx: TenantTx,
    selector: AccountSelector,
  ): Promise<{
    accounts: AccountSummary[];
    pending_count: number;
    alert_80_percent: boolean;
    blocked: boolean;
  }> {
    const discovered = await this.discoverAccounts(tx, selector),
      rows = (
        await tx.query(
          "SELECT id account_id,scope,funding,limit_micros,reserved_micros,spent_micros,period_start,period_end FROM budget_accounts WHERE id=ANY($1::uuid[])ORDER BY id",
          [discovered.account_ids],
        )
      ).rows as AccountSummary[],
      pending = Number(
        (
          await tx.query(
            "SELECT ((SELECT count(*) FROM ai_usage_reservations WHERE state IN('reserved','unknown'))+(SELECT count(*) FROM privacy_financial_records WHERE state IN('reserved','unknown')))::int n",
          )
        ).rows[0].n,
      );
    return {
      accounts: rows,
      pending_count: pending,
      alert_80_percent: rows.some(
        (a) =>
          (BigInt(a.reserved_micros) + BigInt(a.spent_micros)) * 100n >=
          BigInt(a.limit_micros) * 80n,
      ),
      blocked:
        pending >= 5 ||
        rows.some(
          (a) =>
            BigInt(a.reserved_micros) + BigInt(a.spent_micros) >=
            BigInt(a.limit_micros),
        ),
    };
  }
  async reconcileAnonymous(
    tx: TenantTx,
    actor: Member,
    financialId: string,
    input: AnonymousReconciliation,
  ): Promise<void> {
    uuid(financialId);
    await workspace(tx);
    const current = await member(tx, actor, "owner");
    if (!input || !["settle", "release", "used"].includes(input.kind))
      throw new DomainError(422, "INVALID_USAGE_RESOLUTION");
    const row = (
      await tx.query(
        "SELECT id,state,call_pending,amount_micros,settled_micros,funding,external_usage_id,price || jsonb_build_object('input_micros_per_million',price->>'input_micros_per_million','output_micros_per_million',price->>'output_micros_per_million','reasoning_micros_per_million',price->>'reasoning_micros_per_million') AS price,resolution_kind,resolution_proof FROM privacy_financial_records WHERE id=$1",
        [financialId],
      )
    ).rows[0];
    if (!row) throw new DomainError(404, "NOT_FOUND");
    if (row.funding === "platform")
      throw new DomainError(403, "PLATFORM_FINANCE_REQUIRED");
    let actual: ActualUsage | null = null;
    let proof: string | null = null;
    if (input.kind === "settle") {
      const price = anonymousPrice(row.price);
      if (!price) throw new DomainError(503, "PRIVACY_PRICE_UNAVAILABLE");
      actual = input.actual;
      const cost = actualCost(price, actual);
      if (BigInt(cost) > BigInt(row.amount_micros))
        throw new DomainError(409, "USAGE_BOUND_EXCEEDED");
    } else if (input.kind === "release") {
      if (!["NOT_STARTED", "PROVIDER_CONFIRMED_ZERO"].includes(input.proof))
        throw new DomainError(422, "USAGE_ZERO_PROOF_REQUIRED");
      if (row.state === "unknown" && input.proof === "NOT_STARTED")
        throw new DomainError(409, "USAGE_RESERVATION_CONFLICT");
      proof = input.proof;
    } else {
      if (input.acknowledge !== true)
        throw new DomainError(422, "UNKNOWN_RESOLUTION_ACK_REQUIRED");
      const price = row.price ?? {};
      if (
        row.state !== "settled" &&
        (BigInt(row.amount_micros) !== 0n ||
          price.max_input_tokens !== undefined ||
          price.input_micros_per_million != null ||
          price.output_micros_per_million != null ||
          price.reasoning_micros_per_million != null)
      )
        throw new DomainError(422, "INVALID_USAGE_RESOLUTION");
    }
    try {
      await tx.query(
        "SELECT privacy_reconcile_financial($1,$2,$3,$4,$5::jsonb,$6)",
        [
          financialId,
          current.membershipId,
          current.userId,
          input.kind,
          actual
            ? {
                input_tokens: actual.input_tokens,
                output_tokens: actual.output_tokens,
                reasoning_tokens: actual.reasoning_tokens,
                attempts: actual.attempts,
                ...(actual.external_usage_id
                  ? { external_usage_id: actual.external_usage_id }
                  : {}),
              }
            : null,
          proof,
        ],
      );
    } catch (error) {
      const code = (error as { message?: string }).message;
      const statuses: Record<string, number> = {
        NOT_FOUND: 404,
        INVALID_USAGE_RESOLUTION: 422,
        USAGE_ZERO_PROOF_REQUIRED: 422,
        PLATFORM_FINANCE_REQUIRED: 403,
        PRIVACY_PRICE_UNAVAILABLE: 503,
        INVALID_USAGE: 422,
        USAGE_OVERFLOW: 422,
        USAGE_BOUND_EXCEEDED: 409,
        USAGE_RESERVATION_CONFLICT: 409,
      };
      if (code && statuses[code]) throw new DomainError(statuses[code]!, code);
      throw error;
    }
  }
}
