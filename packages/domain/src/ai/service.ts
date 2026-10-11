import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import {
  withTenant,
  type TenantTx,
} from "../../../db/src/tenant-transaction.js";
import { memberTx, audit } from "../workspaces/service.js";
import { ensureAISettings } from "../knowledge/service.js";
import {
  AIProviderError,
  type AIProvider,
  type GenerateInput,
  type GeneratedReply,
} from "../ports/ai-provider.js";
import { UsageBudgetService, type LockedUsageContext } from "./budget.js";
import {
  actualCost,
  validatePriceSnapshot,
  type PriceSnapshot,
  type ActualUsage,
} from "./pricing.js";
import type { AIProviderMetadata } from "../ports/ai-provider.js";
type AccountingIntent =
  | { kind: "settle"; payload: ActualUsage }
  | { kind: "release"; payload: { proof: "NOT_STARTED" } }
  | {
      kind: "unknown";
      payload: {
        reason:
          | "TIMEOUT"
          | "ABORTED"
          | "PROVIDER_FAILED"
          | "USAGE_BOUND_EXCEEDED";
      };
    };
export class AIService {
  private budget = new UsageBudgetService();
  private lateSettlements = new Set<Promise<void>>();
  private pending = new Map<string, Promise<void>>();
  private controllers = new Set<AbortController>();
  private stopping = false;
  async tick(jobs: Pool) {
    if (this.stopping) return;
    const accounting = (
      await jobs.query("SELECT * FROM due_ai_usage_intents(100)")
    ).rows;
    for (const item of accounting)
      await this.reconcileUsage(item.workspace_id, item.ref_id);
    const due = (await jobs.query("SELECT * FROM due_jobs(100)")).rows;
    for (const item of due.filter((x) => x.kind.startsWith("ai.usage."))) {
      await withTenant(this.pool, item.workspace_id, async (tx) => {
        const ids = await this.budget.reservationAccounts(tx, item.ref_id);
        const ctx = await this.budget.lockUsageAccounts(tx, ids);
        await this.budget.escalateUnknown(ctx, item.ref_id);
      });
    }
    for (const workspace of new Set<string>(
      due.filter((x) => x.kind === "ai.watchdog").map((x) => x.workspace_id),
    ))
      await this.expire(workspace);
    for (const item of due) {
      if (this.stopping || this.pending.size >= 8) break;
      if (item.kind !== "ai.run" || this.pending.has(item.ref_id)) continue;
      const promise = this.execute(item.workspace_id, item.ref_id)
        .catch(() => {})
        .finally(() => this.pending.delete(item.ref_id));
      this.pending.set(item.ref_id, promise);
    }
  }
  async stop() {
    this.stopping = true;
    for (const controller of this.controllers) controller.abort();
    await Promise.all(this.pending.values());
    await Promise.all(this.lateSettlements);
  }

  constructor(
    private pool: Pool,
    private providers: Map<string, AIProvider>,
    private mode: "selfhosted" | "saas" = "selfhosted",
  ) {}
  private provider(workspaceId: string, kind: string) {
    return (
      this.providers.get(`${workspaceId.toLowerCase()}:${kind}`) ??
      (this.mode === "selfhosted" ? this.providers.get(kind) : undefined)
    );
  }
  available(workspaceId: string) {
    const prefix = `${workspaceId.toLowerCase()}:`;
    const kinds = [...this.providers.keys()].flatMap((key) =>
      key.startsWith(prefix)
        ? [key.slice(prefix.length)]
        : this.mode === "selfhosted" && !key.includes(":")
          ? [key]
          : [],
    );
    return [...new Set(kinds)].sort();
  }
  private metadata(provider: AIProvider): AIProviderMetadata {
    const meta = provider.metadata?.() ?? {
      accounting: "unpriced_cli_calls",
      embeddings: false,
      usageLookup: false,
    };
    if (meta.accounting === "priced") {
      if (
        meta.bounded !== true ||
        !["byok", "selfhosted", "platform"].includes(meta.funding) ||
        meta.usageLookup !== meta.price.usage_lookup
      )
        throw new DomainError(409, "AI_PRICE_UNAVAILABLE");
      if (meta.usageLookup)
        throw new DomainError(409, "AI_USAGE_LOOKUP_UNAVAILABLE");
      return { ...meta, price: validatePriceSnapshot(meta.price) };
    }
    return {
      accounting: "unpriced_cli_calls",
      embeddings: false,
      usageLookup: false,
    };
  }
  async configure(
    actor: Member,
    siteId: string,
    input: { provider: string; enabled: boolean; call_limit: number },
  ) {
    if (input.enabled && !this.provider(actor.workspaceId, input.provider))
      throw new DomainError(409, "AI_PROVIDER_UNAVAILABLE");
    if (
      !Number.isInteger(input.call_limit) ||
      input.call_limit < 1 ||
      input.call_limit > 100000
    )
      throw new DomainError(422, "INVALID_CALL_LIMIT");
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        requireRole(a, "admin");
        await ensureAISettings(tx, siteId);
        const row = (
          await tx.query(
            "UPDATE site_ai_settings SET provider=$2,enabled=$3,call_limit=$4 WHERE site_id=$1 RETURNING *",
            [siteId, input.provider, input.enabled, input.call_limit],
          )
        ).rows[0];
        await audit(tx, a, "ai.configured", siteId);
        return row;
      },
      true,
    );
  }
  async settings(actor: Member, siteId: string) {
    return memberTx(this.pool, actor, async (tx) => {
      await ensureAISettings(tx, siteId);
      return {
        ...(
          await tx.query("SELECT * FROM site_ai_settings WHERE site_id=$1", [
            siteId,
          ])
        ).rows[0],
        available_providers: this.available(actor.workspaceId),
        accounting:
          this.provider(
            actor.workspaceId,
            (
              await tx.query(
                "SELECT provider FROM site_ai_settings WHERE site_id=$1",
                [siteId],
              )
            ).rows[0].provider,
          )?.metadata?.().accounting ?? "unpriced_cli_calls",
        pending_unknown: Number(
          (
            await tx.query(
              "SELECT count(*) FROM ai_call_ledger WHERE state IN('reserved','unknown')",
            )
          ).rows[0].count,
        ),
      };
    });
  }
  async usage(actor: Member) {
    return memberTx(this.pool, actor, async (tx) => {
      const counts = (
        await tx.query(
          "SELECT state,count(*)::int AS count FROM ai_call_ledger GROUP BY state ORDER BY state",
        )
      ).rows;
      const unresolved = (
        await tx.query(
          "SELECT r.id,r.site_id,r.created_at,r.error_code,u.funding,u.state AS usage_state FROM ai_runs r JOIN ai_call_ledger c ON c.run_id=r.id AND c.workspace_id=r.workspace_id LEFT JOIN ai_usage_reservations u ON u.run_id=r.id AND u.workspace_id=r.workspace_id WHERE c.state='unknown' ORDER BY r.created_at,r.id LIMIT 20",
        )
      ).rows;
      return { counts, pending_limit: 5, unresolved };
    });
  }
  async configureBudget(
    actor: Member,
    siteId: string | null,
    input: Parameters<UsageBudgetService["configureLocalPolicy"]>[3],
  ) {
    return memberTx(
      this.pool,
      actor,
      (tx, current) =>
        this.budget.configureLocalPolicy(tx, current, siteId, input),
      true,
    );
  }
  async budgetSummary(
    actor: Member,
    siteId: string,
    funding: "byok" | "selfhosted" | "platform",
  ) {
    return memberTx(
      this.pool,
      actor,
      (tx) => this.budget.summary(tx, { siteId, funding }),
      true,
    );
  }
  async resolveUnknown(
    actor: Member,
    id: string,
    input: Parameters<UsageBudgetService["resolveLocalUnknown"]>[3],
  ) {
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        const ids = await this.budget.reservationAccounts(tx, id);
        if (ids.length) {
          const ctx = await this.budget.lockUsageAccounts(tx, ids);
          await this.budget.resolveLocalUnknown(ctx, current, id, input);
          await tx.query(
            "UPDATE ai_usage_intents SET state='applied',applied_at=now()WHERE run_id=$1",
            [id],
          );
        } else {
          const member = (
            await tx.query(
              "SELECT role FROM memberships WHERE id=$1 FOR UPDATE",
              [current.membershipId],
            )
          ).rows[0];
          requireRole({ ...current, role: member.role }, "owner");
          if (
            input.acknowledge_duplicate_cost_risk !== true ||
            input.actual !== null ||
            input.proof !== "ACKNOWLEDGED_DUPLICATE_COST_RISK" ||
            !input.reason?.trim() ||
            input.reason.length > 1000
          )
            throw new DomainError(422, "INVALID_USAGE_RESOLUTION");
          const run = (
            await tx.query(
              "SELECT r.id,c.state FROM ai_runs r JOIN ai_call_ledger c ON c.run_id=r.id AND c.workspace_id=r.workspace_id WHERE r.id=$1 FOR UPDATE OF r",
              [id],
            )
          ).rows[0];
          if (!run) throw new DomainError(404, "NOT_FOUND");
          if (run.state !== "unknown") {
            const prior = (
              await tx.query(
                "SELECT safe_metadata FROM audit_events WHERE resource_id=$1 AND action='ai.calls.resolved'",
                [id],
              )
            ).rows[0];
            if (
              run.state === "released" &&
              prior?.safe_metadata.reason === input.reason &&
              prior?.safe_metadata.proof === input.proof
            )
              return { resolved: true };
            throw new DomainError(409, "USAGE_RESERVATION_CONFLICT");
          }
          await tx.query(
            "INSERT INTO audit_events(workspace_id,actor_ref,action,resource_id,safe_metadata)VALUES($1,$2,'ai.calls.resolved', $3,$4)",
            [
              tx.workspaceId,
              { user_id: current.userId, membership_id: current.membershipId },
              id,
              {
                proof: input.proof,
                reason: input.reason,
                acknowledge_duplicate_cost_risk: true,
              },
            ],
          );
        }
        await tx.query("UPDATE ai_call_ledger SET state=$2 WHERE run_id=$1", [
          id,
          input.actual === null ? "released" : "used",
        ]);
        return { resolved: true };
      },
      true,
    );
  }
  async request(actor: Member, conversationId: string, key: string) {
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        const existing = (
          await tx.query(
            "SELECT * FROM ai_runs WHERE conversation_id=$1 AND requested_by=$2 AND request_key=$3",
            [conversationId, a.membershipId, key],
          )
        ).rows[0];
        if (existing) return this.projection(existing);
        // Discover identifiers before locks; workspace lock serializes admission and policy changes.
        let conv = (
          await tx.query("SELECT * FROM conversations WHERE id=$1", [
            conversationId,
          ])
        ).rows[0];
        if (!conv) throw new DomainError(404, "NOT_FOUND");
        await ensureAISettings(tx, conv.site_id);
        let config = (
          await tx.query("SELECT * FROM site_ai_settings WHERE site_id=$1", [
            conv.site_id,
          ])
        ).rows[0];
        const provider = this.provider(tx.workspaceId, config.provider);
        if (!config.enabled || !provider)
          throw new DomainError(409, "AI_PROVIDER_UNAVAILABLE");
        const meta = this.metadata(provider);
        let accounting:
          | { ctx: LockedUsageContext; policy_version: string }
          | undefined;
        if (meta.accounting === "priced") {
          const discovery = await this.budget.discoverAccounts(tx, {
            siteId: conv.site_id,
            funding: meta.funding,
          });
          accounting = {
            ctx: await this.budget.lockUsageAccounts(tx, discovery.account_ids),
            policy_version: discovery.policy_version,
          };
        }
        await tx.query("SELECT id FROM memberships WHERE id=$1 FOR UPDATE", [
          a.membershipId,
        ]);
        const site = (
          await tx.query("SELECT state FROM sites WHERE id=$1 FOR UPDATE", [
            conv.site_id,
          ])
        ).rows[0];
        config = (
          await tx.query(
            "SELECT * FROM site_ai_settings WHERE site_id=$1 FOR UPDATE",
            [conv.site_id],
          )
        ).rows[0];
        const visitor = (
          await tx.query(
            "SELECT deleted_at,blocked_at FROM visitors WHERE id=$1 FOR UPDATE",
            [conv.visitor_id],
          )
        ).rows[0];
        conv = (
          await tx.query("SELECT * FROM conversations WHERE id=$1 FOR UPDATE", [
            conversationId,
          ])
        ).rows[0];
        if (
          site?.state !== "active" ||
          !visitor ||
          visitor.deleted_at ||
          visitor.blocked_at
        )
          throw new DomainError(404, "NOT_FOUND");
        if (!["open", "pending"].includes(conv.status))
          throw new DomainError(409, "CONVERSATION_CLOSED");
        if (
          Number(
            (
              await tx.query(
                "SELECT count(*) FROM ai_call_ledger WHERE state IN('reserved','unknown')",
              )
            ).rows[0].count,
          ) >= 5
        )
          throw new DomainError(409, "AI_PENDING_LIMIT");
        if (
          (
            await tx.query(
              "SELECT 1 FROM ai_runs WHERE conversation_id=$1 AND state IN('queued','running')",
              [conversationId],
            )
          ).rows.length
        )
          throw new DomainError(409, "AI_RUN_ACTIVE");
        if (
          Number(
            (
              await tx.query(
                "SELECT count(*)FROM ai_runs WHERE conversation_id=$1 AND created_at>now()-interval'10 minutes'",
                [conversationId],
              )
            ).rows[0].count,
          ) >= 5
        )
          throw new DomainError(429, "AI_RATE_LIMIT");
        if (
          Number(
            (
              await tx.query(
                "SELECT count(*)FROM ai_call_ledger WHERE site_id=$1 AND period=date_trunc('month',now()AT TIME ZONE'UTC')::date AND state<>'released'",
                [conv.site_id],
              )
            ).rows[0].count,
          ) >= config.call_limit
        )
          throw new DomainError(409, "AI_CALL_LIMIT");
        const trigger = (
          await tx.query(
            "SELECT max(seq)AS seq FROM messages WHERE conversation_id=$1 AND sender_kind='visitor'AND visibility='public'",
            [conv.id],
          )
        ).rows[0].seq;
        if (!trigger) throw new DomainError(409, "NO_VISITOR_QUESTION");
        const run = (
          await tx.query(
            "INSERT INTO ai_runs(workspace_id,site_id,conversation_id,request_key,requested_by,provider,trigger_seq,handling_version,knowledge_version)VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)RETURNING *",
            [
              tx.workspaceId,
              conv.site_id,
              conv.id,
              key,
              a.membershipId,
              config.provider,
              trigger,
              conv.handling_version,
              config.knowledge_version,
            ],
          )
        ).rows[0];
        if (accounting && meta.accounting === "priced")
          await this.budget.reserveUsage(
            accounting.ctx,
            run.id,
            {
              price: meta.price,
              input_tokens: meta.price.max_input_tokens,
              output_tokens: meta.price.max_output_tokens,
              reasoning_tokens: meta.price.max_reasoning_tokens,
              attempts: meta.price.max_attempts,
            },
            {
              siteId: conv.site_id,
              funding: meta.funding,
              policy_version: accounting.policy_version,
            },
          );
        await tx.query(
          "INSERT INTO ai_call_ledger(workspace_id,site_id,run_id)VALUES($1,$2,$3)",
          [tx.workspaceId, conv.site_id, run.id],
        );
        await tx.query(
          "INSERT INTO scheduler_due(workspace_id,kind,ref_id,due_at)VALUES($1,'ai.run',$2,now()),($1,'ai.watchdog',$2,$3)",
          [tx.workspaceId, run.id, run.deadline_at],
        );
        return this.projection(run);
      },
      true,
    );
  }
  private projection(row: any) {
    const { lease_token, effect_lease, ...publicRow } = row;
    return publicRow;
  }
  async get(actor: Member, id: string) {
    return memberTx(this.pool, actor, async (tx) => {
      const row = (
        await tx.query(
          "SELECT r.*,u.state AS usage_state FROM ai_runs r LEFT JOIN ai_usage_reservations u ON u.run_id=r.id AND u.workspace_id=r.workspace_id WHERE r.id=$1",
          [id],
        )
      ).rows[0];
      if (!row) throw new DomainError(404, "NOT_FOUND");
      if (row.state === "succeeded" && !(await this.lock(tx, row)))
        return this.projection({
          ...row,
          state: "suppressed",
          answer: null,
          citation_ids: [],
        });
      return this.projection(row);
    });
  }
  private async lock(tx: TenantTx, run: any) {
    const workspace = (
      await tx.query(
        "SELECT lifecycle FROM workspaces WHERE id=$1 FOR UPDATE",
        [tx.workspaceId],
      )
    ).rows[0];
    const requester = (
      await tx.query("SELECT state FROM memberships WHERE id=$1 FOR UPDATE", [
        run.requested_by,
      ])
    ).rows[0];
    const site = (
      await tx.query("SELECT state FROM sites WHERE id=$1 FOR UPDATE", [
        run.site_id,
      ])
    ).rows[0];
    const settings = (
      await tx.query(
        "SELECT * FROM site_ai_settings WHERE site_id=$1 FOR UPDATE",
        [run.site_id],
      )
    ).rows[0];
    const discovered = (
      await tx.query("SELECT visitor_id FROM conversations WHERE id=$1", [
        run.conversation_id,
      ])
    ).rows[0];
    const visitor = discovered
      ? (
          await tx.query(
            "SELECT deleted_at,blocked_at FROM visitors WHERE id=$1 FOR UPDATE",
            [discovered.visitor_id],
          )
        ).rows[0]
      : undefined;
    const conv = (
      await tx.query("SELECT * FROM conversations WHERE id=$1 FOR UPDATE", [
        run.conversation_id,
      ])
    ).rows[0];
    const trigger = (
      await tx.query(
        "SELECT max(seq)AS seq FROM messages WHERE conversation_id=$1 AND sender_kind='visitor'AND visibility='public'",
        [run.conversation_id],
      )
    ).rows[0].seq;
    return Boolean(
      conv &&
        visitor &&
        workspace?.lifecycle === "active" &&
        site?.state === "active" &&
        requester?.state === "active" &&
        !visitor.deleted_at &&
        !visitor.blocked_at &&
        ["open", "pending"].includes(conv.status) &&
        settings?.enabled &&
        settings.provider === run.provider &&
        settings.knowledge_version === run.knowledge_version &&
        conv.handling_version === run.handling_version &&
        String(trigger) === String(run.trigger_seq),
    );
  }
  private async usageIntent(
    tx: TenantTx,
    id: string,
    intent: AccountingIntent,
  ) {
    const reservation = (
      await tx.query(
        "SELECT state FROM ai_usage_reservations WHERE run_id=$1",
        [id],
      )
    ).rows[0];
    if (!reservation || ["settled", "released"].includes(reservation.state))
      return;
    const prior = (
      await tx.query("SELECT kind FROM ai_usage_intents WHERE run_id=$1", [id])
    ).rows[0];
    if (prior && prior.kind !== "unknown") return;
    await tx.query(
      "INSERT INTO ai_usage_intents(workspace_id,run_id,kind,payload)VALUES($1,$2,$3,$4)ON CONFLICT(run_id)DO UPDATE SET kind=EXCLUDED.kind,payload=EXCLUDED.payload,state='pending',applied_at=NULL",
      [tx.workspaceId, id, intent.kind, intent.payload],
    );
  }
  async reconcileUsage(workspaceId: string, id: string) {
    return withTenant(this.pool, workspaceId, async (tx) => {
      const ids = await this.budget.reservationAccounts(tx, id);
      if (!ids.length) return;
      const ctx = await this.budget.lockUsageAccounts(tx, ids);
      await tx.query("SELECT id FROM ai_runs WHERE id=$1 FOR UPDATE", [id]);
      const intent = (
        await tx.query(
          "SELECT * FROM ai_usage_intents WHERE run_id=$1 AND state='pending' FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!intent) return;
      if (intent.kind === "settle")
        await this.budget.settleUsage(ctx, id, intent.payload);
      else if (intent.kind === "release")
        await this.budget.releaseUsage(ctx, id, intent.payload.proof);
      else await this.budget.markUsageUnknown(ctx, id, intent.payload.reason);
      if (intent.kind === "settle" || intent.kind === "release")
        await tx.query(
          "UPDATE ai_call_ledger SET state=$2 WHERE run_id=$1 AND state IN('reserved','unknown')",
          [id, intent.kind === "settle" ? "used" : "released"],
        );
      await tx.query(
        "UPDATE ai_usage_intents SET state='applied',applied_at=now()WHERE run_id=$1",
        [id],
      );
    });
  }
  private intent(
    price: PriceSnapshot | undefined,
    result: GeneratedReply | undefined,
    errorCode: string | undefined,
  ): AccountingIntent {
    if (result?.usage && price) {
      try {
        actualCost(price, result.usage);
        return {
          kind: "settle",
          payload: {
            input_tokens: result.usage.input_tokens,
            output_tokens: result.usage.output_tokens,
            reasoning_tokens: result.usage.reasoning_tokens,
            attempts: result.usage.attempts,
            ...(result.usage.external_usage_id
              ? { external_usage_id: result.usage.external_usage_id }
              : {}),
          },
        };
      } catch {
        return { kind: "unknown", payload: { reason: "USAGE_BOUND_EXCEEDED" } };
      }
    }
    if (["BUSY", "AUTH_UNAVAILABLE", "INPUT_LIMIT"].includes(errorCode ?? ""))
      return { kind: "release", payload: { proof: "NOT_STARTED" } };
    return {
      kind: "unknown",
      payload: {
        reason:
          errorCode === "TIMEOUT"
            ? "TIMEOUT"
            : errorCode === "ABORTED"
              ? "ABORTED"
              : "PROVIDER_FAILED",
      },
    };
  }
  private async recordLateUsage(
    workspaceId: string,
    id: string,
    lease: string,
    price: PriceSnapshot | undefined,
    result: GeneratedReply,
  ) {
    const intent = this.intent(price, result, undefined);
    if (intent.kind !== "settle") return;
    await withTenant(this.pool, workspaceId, async (tx) => {
      await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        workspaceId,
      ]);
      const run = (
        await tx.query(
          "SELECT id FROM ai_runs WHERE id=$1 AND effect_lease=$2 FOR UPDATE",
          [id, lease],
        )
      ).rows[0];
      if (!run) return;
      await this.usageIntent(tx, id, intent);
    });
    await this.reconcileUsage(workspaceId, id);
  }
  async execute(workspaceId: string, id: string) {
    const claim = await withTenant(this.pool, workspaceId, async (tx) => {
      // Publication locks never acquire budget accounts; accounting has its own transaction.
      await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        workspaceId,
      ]);
      const run = (
        await tx.query("SELECT * FROM ai_runs WHERE id=$1 AND state='queued'", [
          id,
        ])
      ).rows[0];
      if (!run) return;
      const provider = this.provider(workspaceId, run.provider);
      const reservation = (
        await tx.query(
          "SELECT p.snapshot,r.funding,r.upper_cost_micros FROM ai_usage_reservations r JOIN ai_price_snapshots p ON p.id=r.price_id AND p.workspace_id=r.workspace_id WHERE r.run_id=$1",
          [id],
        )
      ).rows[0];
      let priceValid = false;
      try {
        const meta = provider && this.metadata(provider);
        priceValid = reservation
          ? Boolean(
              meta?.accounting === "priced" &&
                meta.funding === reservation.funding &&
                JSON.stringify(meta.price) ===
                  JSON.stringify(validatePriceSnapshot(reservation.snapshot)),
            )
          : meta?.accounting === "unpriced_cli_calls";
      } catch {
        priceValid = false;
      }
      await tx.query(
        "DELETE FROM scheduler_due WHERE kind='ai.run'AND ref_id=$1",
        [id],
      );
      const valid = await this.lock(tx, run);
      await tx.query("SELECT id FROM ai_runs WHERE id=$1 FOR UPDATE", [id]);
      if (
        !valid ||
        !provider ||
        !priceValid ||
        new Date(run.deadline_at).getTime() <= Date.now()
      ) {
        await tx.query(
          "UPDATE ai_runs SET state='suppressed',finished_at=now()WHERE id=$1",
          [id],
        );
        if (!reservation)
          await tx.query(
            "UPDATE ai_call_ledger SET state='released'WHERE run_id=$1 AND state IN('reserved','unknown')",
            [id],
          );
        await this.usageIntent(tx, id, {
          kind: "release",
          payload: { proof: "NOT_STARTED" },
        });
        await tx.query(
          "DELETE FROM scheduler_due WHERE kind='ai.watchdog'AND ref_id=$1",
          [id],
        );
        return;
      }
      const site = (
        await tx.query("SELECT default_locale FROM sites WHERE id=$1", [
          run.site_id,
        ])
      ).rows[0];
      const rows = (
        await tx.query(
          "SELECT sender_kind,body FROM messages WHERE conversation_id=$1 AND visibility='public'AND seq<=$2 ORDER BY seq DESC LIMIT 30",
          [run.conversation_id, run.trigger_seq],
        )
      ).rows.reverse();
      const question =
        rows.filter((x) => x.sender_kind === "visitor").at(-1)?.body ?? "";
      const query = (
        await tx.query(
          "SELECT replace(plainto_tsquery($1::regconfig,$2)::text,' & ',' | ')::tsquery AS query",
          [site.default_locale === "ru" ? "russian" : "english", question],
        )
      ).rows[0].query;
      const trimBytes = (value: string, max: number) => {
        let bytes = 0,
          result = "";
        for (const point of value) {
          const next = Buffer.byteLength(point);
          if (bytes + next > max) break;
          bytes += next;
          result += point;
        }
        return result;
      };
      const sources = (
        await tx.query(
          "SELECT k.id,k.body FROM knowledge_chunks k JOIN knowledge_sources s ON s.id=k.source_id AND s.workspace_id=k.workspace_id WHERE k.site_id=$1 AND s.published AND s.version=k.source_version AND k.search@@$2::tsquery ORDER BY ts_rank(k.search,$2::tsquery)DESC,k.id LIMIT 6",
          [run.site_id, query],
        )
      ).rows.map((x) => ({ id: x.id, text: trimBytes(x.body, 5000) }));
      const history: GenerateInput["messages"] = [];
      let historyBytes = 0;
      for (const message of [...rows].reverse()) {
        const text = trimBytes(message.body, Math.max(0, 10000 - historyBytes));
        if (!text) break;
        historyBytes += Buffer.byteLength(text);
        history.unshift({ sender: message.sender_kind, text });
      }
      const lease = randomUUID();
      await tx.query(
        "UPDATE ai_runs SET state='running',lease_token=$2,effect_lease=$2 WHERE id=$1",
        [id, lease],
      );
      return {
        run,
        lease,
        provider: provider!,
        price: reservation?.snapshot as PriceSnapshot | undefined,
        upperCostMicros: reservation?.upper_cost_micros as string | undefined,
        input: {
          locale: site.default_locale,
          question,
          messages: history,
          sources,
        } as GenerateInput,
      };
    });
    if (!claim) {
      await this.reconcileUsage(workspaceId, id);
      return;
    }
    let result: GeneratedReply | undefined, errorCode: string | undefined;
    const controller = new AbortController(),
      remaining = new Date(claim.run.deadline_at).getTime() - Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false,
      finishCompletion!: () => void;
    const completed = new Promise<void>((resolve) => {
      finishCompletion = resolve;
    });
    this.controllers.add(controller);
    try {
      const provider = claim.provider;
      if (!provider) throw new AIProviderError("AUTH_UNAVAILABLE");
      if (remaining <= 0) throw new AIProviderError("TIMEOUT");
      const generated = provider.generate(claim.input, {
        timeoutMs: remaining,
        signal: controller.signal,
        ...(claim.price
          ? {
              usageBound: {
                price: claim.price,
                upperCostMicros: claim.upperCostMicros!,
              },
            }
          : {}),
      });
      void generated.then(
        (value) => {
          if (!timedOut) return;
          const late = completed
            .then(() =>
              this.recordLateUsage(
                workspaceId,
                id,
                claim.lease,
                claim.price,
                value,
              ),
            )
            .catch(() => {})
            .finally(() => this.lateSettlements.delete(late));
          this.lateSettlements.add(late);
        },
        () => {},
      );
      result = await Promise.race([
        generated,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new AIProviderError("TIMEOUT"));
          }, remaining);
        }),
      ]);
      const allowed = new Set(claim.input.sources.map((x) => x.id));
      if (
        typeof result.answer !== "string" ||
        [...result.answer].length > 8000 ||
        !Array.isArray(result.citation_ids) ||
        result.citation_ids.length > 6 ||
        result.citation_ids.some((x) => !allowed.has(x)) ||
        typeof result.handoff !== "boolean" ||
        (!result.handoff &&
          (!result.answer.trim() || !result.citation_ids.length))
      )
        throw new AIProviderError("INVALID_OUTPUT");
    } catch (error) {
      errorCode =
        error instanceof AIProviderError ? error.code : "PROVIDER_FAILED";
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
    try {
      await withTenant(this.pool, workspaceId, async (tx) => {
        await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
          workspaceId,
        ]);
        const run = (
          await tx.query(
            "SELECT * FROM ai_runs WHERE id=$1 AND effect_lease=$2",
            [id, claim.lease],
          )
        ).rows[0];
        if (!run) return;
        await tx.query(
          "DELETE FROM scheduler_due WHERE kind='ai.run'AND ref_id=$1",
          [id],
        );
        const fences = await this.lock(tx, run);
        await tx.query("SELECT id FROM ai_runs WHERE id=$1 FOR UPDATE", [id]);
        const valid =
          fences &&
          run.state === "running" &&
          run.lease_token === claim.lease &&
          new Date(run.deadline_at).getTime() > Date.now();
        const intent = this.intent(claim.price, result, errorCode);
        await this.usageIntent(tx, id, intent);
        const unknownUsage = Boolean(claim.price && intent.kind === "unknown");
        const noCall =
          errorCode === "BUSY" ||
          errorCode === "AUTH_UNAVAILABLE" ||
          errorCode === "INPUT_LIMIT";
        const state = !valid
          ? "suppressed"
          : errorCode
            ? noCall
              ? "failed"
              : "unknown"
            : "succeeded";
        await tx.query(
          "UPDATE ai_runs SET state=$2,answer=$3,citation_ids=$4,handoff=$5,error_code=$6,finished_at=now(),lease_token=NULL WHERE id=$1",
          [
            id,
            state,
            state === "succeeded" ? result!.answer : null,
            state === "succeeded" ? result!.citation_ids : [],
            state === "succeeded" ? result!.handoff : null,
            errorCode ?? null,
          ],
        );
        // Priced terminal call states commit with monetary settlement in reconciliation.
        if (!claim.price || unknownUsage)
          await tx.query(
            "UPDATE ai_call_ledger SET state=$2 WHERE run_id=$1 AND state IN('reserved','unknown')",
            [
              id,
              unknownUsage
                ? "unknown"
                : errorCode
                  ? noCall
                    ? "released"
                    : "unknown"
                  : "used",
            ],
          );
        await tx.query(
          "DELETE FROM scheduler_due WHERE kind='ai.watchdog'AND ref_id=$1",
          [id],
        );
      });
      await this.reconcileUsage(workspaceId, id);
    } finally {
      finishCompletion();
    }
  }
  async expire(workspaceId: string) {
    return withTenant(this.pool, workspaceId, async (tx) => {
      await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        workspaceId,
      ]);
      const rows = (
        await tx.query(
          "UPDATE ai_runs SET state=CASE WHEN state='running'THEN'unknown'ELSE'suppressed'END,error_code='TIMEOUT',answer=NULL,lease_token=NULL,finished_at=now()WHERE state IN('queued','running')AND deadline_at<=now()RETURNING id,state",
          [],
        )
      ).rows;
      for (const row of rows) {
        await this.usageIntent(
          tx,
          row.id,
          row.state === "unknown"
            ? { kind: "unknown", payload: { reason: "TIMEOUT" } }
            : { kind: "release", payload: { proof: "NOT_STARTED" } },
        );
        await tx.query(
          "UPDATE ai_call_ledger SET state=$2 WHERE run_id=$1 AND state IN('reserved','unknown') AND ($2='unknown' OR NOT EXISTS(SELECT 1 FROM ai_usage_reservations WHERE run_id=$1))",
          [row.id, row.state === "unknown" ? "unknown" : "released"],
        );
        await tx.query(
          "DELETE FROM scheduler_due WHERE kind IN('ai.run','ai.watchdog')AND ref_id=$1",
          [row.id],
        );
      }
      return rows.length;
    });
  }
}
