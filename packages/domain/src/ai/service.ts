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
import { retrieve, utf8Prefix } from "../knowledge/retrieval.js";
import {
  AIProviderError,
  type AIProvider,
  type AIRequestOptions,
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
import {
  digest,
  pinnedIdentity,
  activationSnapshot,
  approvalCurrent,
  runtimeConfig,
} from "./activation.js";
import {
  handoffAutopilot,
  publishAutopilot,
  lifecycleEvent,
} from "./autopilot.js";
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
type GenerationCompletion = {
  workspaceId: string;
  id: string;
  lease: string;
  intent?: AccountingIntent;
  errorCode: string | null;
  priced: boolean;
  invoked: boolean;
  persisted: boolean;
  busy: boolean;
};
export class AIService {
  private budget = new UsageBudgetService();
  private lateSettlements = new Set<Promise<void>>();
  private generationCompletions = new Map<string, GenerationCompletion>();
  private pending = new Map<string, Promise<void>>();
  private controllers = new Set<AbortController>();
  private activeCalls = new Map<
    string,
    { workspaceId: string; controller: AbortController }
  >();
  private stopping = false;
  async tick(jobs: Pool) {
    if (this.stopping) return;
    await this.reconcileGenerationCompletions(jobs);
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
    const activation = (
      await jobs.query("SELECT * FROM due_ai_lifecycle('ai.activation',100)")
    ).rows;
    for (const item of activation) {
      if (this.stopping || this.pending.size >= 4) break;
      const key = `activation:${item.workspace_id}`;
      if (this.pending.has(key)) continue;
      const promise = this.advanceActivation(item.workspace_id)
        .catch(() => {})
        .finally(() => this.pending.delete(key));
      this.pending.set(key, promise);
    }
    const runs = (
      await jobs.query("SELECT * FROM due_ai_lifecycle('ai.run',100)")
    ).rows;
    for (const item of runs) {
      if (this.stopping || this.pending.size >= 4) break;
      if (this.pending.has(item.ref_id)) continue;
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
    for (const completion of this.generationCompletions.values())
      await this.flushGenerationCompletion(completion);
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
  private async currentApproval(tx: TenantTx, config: any) {
    return approvalCurrent(
      tx,
      config,
      pinnedIdentity(this.provider(tx.workspaceId, config.provider)),
    );
  }
  async beginActivation(
    actor: Member,
    siteId: string,
    input: { questions: string[]; request_key: string },
  ) {
    const q = input.questions;
    if (
      !Array.isArray(q) ||
      q.length !== 20 ||
      q.some(
        (x) => typeof x !== "string" || !x.trim() || [...x].length > 8000,
      ) ||
      new Set(q.map((x) => x.trim().replace(/\s+/g, " ").toLowerCase()))
        .size !== 20
    )
      throw new DomainError(422, "INVALID_ACTIVATION_QUESTIONS");
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        requireRole(a, "admin");
        await ensureAISettings(tx, siteId);
        const config = (
          await tx.query(
            "SELECT * FROM site_ai_settings WHERE site_id=$1 FOR UPDATE",
            [siteId],
          )
        ).rows[0];
        const identity = pinnedIdentity(
          this.provider(tx.workspaceId, config.provider),
        );
        if (!identity) throw new DomainError(409, "AI_IDENTITY_UNPINNED");
        const inputHash = digest(q),
          old = (
            await tx.query(
              "SELECT * FROM ai_activation_suites WHERE site_id=$1 AND requested_by=$2 AND request_key=$3",
              [siteId, a.membershipId, input.request_key],
            )
          ).rows[0];
        if (old) {
          if (old.input_sha256 !== inputHash)
            throw new DomainError(409, "IDEMPOTENCY_CONFLICT");
          return old;
        }
        const snapshot = await activationSnapshot(tx, siteId, identity);
        const suite = (
          await tx.query(
            "INSERT INTO ai_activation_suites(workspace_id,site_id,requested_by,request_key,input_sha256,snapshot_sha256,identity) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *",
            [
              tx.workspaceId,
              siteId,
              a.membershipId,
              input.request_key,
              inputHash,
              snapshot,
              identity,
            ],
          )
        ).rows[0];
        for (const [ordinal, question] of q.entries())
          await tx.query(
            "INSERT INTO ai_activation_cases(workspace_id,site_id,suite_id,ordinal,question) VALUES($1,$2,$3,$4,$5)",
            [tx.workspaceId, siteId, suite.id, ordinal, question],
          );
        await tx.query(
          "INSERT INTO scheduler_due(workspace_id,kind,ref_id,due_at) VALUES($1,'ai.activation',$2,now())",
          [tx.workspaceId, suite.id],
        );
        return suite;
      },
      true,
    );
  }
  private async activationView(tx: TenantTx, siteId: string, suiteId: string) {
    const suite = (
      await tx.query(
        "SELECT * FROM ai_activation_suites WHERE id=$1 AND site_id=$2",
        [suiteId, siteId],
      )
    ).rows[0];
    if (!suite) throw new DomainError(404, "NOT_FOUND");
    const config = (
      await tx.query("SELECT * FROM site_ai_settings WHERE site_id=$1", [
        siteId,
      ])
    ).rows[0];
    const current =
      suite.snapshot_sha256 ===
      (await activationSnapshot(
        tx,
        siteId,
        pinnedIdentity(this.provider(tx.workspaceId, config.provider)),
      ));
    const cases = (
      await tx.query(
        "SELECT c.id,c.question,c.run_id,c.state,r.answer,r.citation_ids,r.handoff,c.answer_sha256,c.label,r.started_at,r.error_code FROM ai_activation_cases c LEFT JOIN ai_runs r ON r.id=c.run_id WHERE c.suite_id=$1 ORDER BY c.ordinal",
        [suiteId],
      )
    ).rows;
    const can_approve =
      current &&
      cases.length === 20 &&
      cases.every(
        (c) =>
          c.state === "succeeded" &&
          c.started_at &&
          c.answer_sha256 &&
          ((c.label === "grounded" &&
            !c.handoff &&
            c.citation_ids.length > 0) ||
            (c.label === "correct_handoff" && c.handoff)),
      );
    return {
      id: suite.id,
      identity: suite.identity,
      state: suite.state,
      snapshot_sha256: suite.snapshot_sha256,
      cases,
      can_approve,
    };
  }
  async activation(actor: Member, siteId: string, suiteId: string) {
    return memberTx(this.pool, actor, async (tx, a) => {
      requireRole(a, "admin");
      return this.activationView(tx, siteId, suiteId);
    });
  }
  async reviewActivation(
    actor: Member,
    siteId: string,
    suiteId: string,
    caseId: string,
    input: {
      label: "grounded" | "correct_handoff" | "bad";
      answer_sha256: string;
    },
  ) {
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        requireRole(a, "admin");
        const view = await this.activationView(tx, siteId, suiteId);
        const item = view.cases.find((c) => c.id === caseId);
        if (!item) throw new DomainError(404, "NOT_FOUND");
        if (
          !["grounded", "correct_handoff", "bad"].includes(input.label) ||
          item.state !== "succeeded" ||
          !item.answer_sha256 ||
          item.answer_sha256 !== input.answer_sha256
        )
          throw new DomainError(409, "AI_REVIEW_CHANGED");
        const config = (
          await tx.query("SELECT * FROM site_ai_settings WHERE site_id=$1", [
            siteId,
          ])
        ).rows[0];
        if (
          view.snapshot_sha256 !==
          (await activationSnapshot(
            tx,
            siteId,
            pinnedIdentity(this.provider(tx.workspaceId, config.provider)),
          ))
        )
          throw new DomainError(409, "AI_ACTIVATION_STALE");
        if (
          (input.label === "grounded" && item.handoff) ||
          (input.label === "correct_handoff" && !item.handoff)
        )
          throw new DomainError(422, "INVALID_ACTIVATION_LABEL");
        await tx.query(
          "UPDATE ai_activation_cases SET label=$2,reviewed_by=$3,reviewed_at=now() WHERE id=$1",
          [caseId, input.label, a.membershipId],
        );
        return { ...item, label: input.label };
      },
      true,
    );
  }
  async approveActivation(
    actor: Member,
    siteId: string,
    suiteId: string,
    input: { acknowledge: true; snapshot_sha256: string },
  ) {
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        requireRole(a, "admin");
        const view = await this.activationView(tx, siteId, suiteId);
        if (
          input.acknowledge !== true ||
          input.snapshot_sha256 !== view.snapshot_sha256
        )
          throw new DomainError(409, "AI_ACTIVATION_STALE");
        if (!view.can_approve)
          throw new DomainError(409, "AI_ACTIVATION_INCOMPLETE");
        const suite = (
          await tx.query(
            "UPDATE ai_activation_suites SET state='approved' WHERE id=$1 RETURNING *",
            [suiteId],
          )
        ).rows[0];
        const settings = (
          await tx.query(
            "UPDATE site_ai_settings SET approved_suite_id=$2,approved_snapshot_sha256=$3,approved_identity=$4,approved_by=$5,approved_knowledge_version=knowledge_version,autopilot_version=autopilot_version+1 WHERE site_id=$1 RETURNING *",
            [
              siteId,
              suiteId,
              suite.snapshot_sha256,
              suite.identity,
              a.membershipId,
            ],
          )
        ).rows[0];
        return { ...settings, approval_current: true };
      },
      true,
    );
  }
  async configureAutopilot(
    actor: Member,
    siteId: string,
    input: { enabled: boolean; expected_version: number },
  ) {
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        requireRole(a, "admin");
        await ensureAISettings(tx, siteId);
        const settings = (
          await tx.query(
            "SELECT * FROM site_ai_settings WHERE site_id=$1 FOR UPDATE",
            [siteId],
          )
        ).rows[0];
        if (typeof input.enabled !== "boolean")
          throw new DomainError(422, "INVALID_AI_OPTIONS");
        if (settings.autopilot_version !== input.expected_version)
          throw new DomainError(409, "VERSION_CONFLICT");
        const current = await this.currentApproval(tx, settings);
        if (input.enabled && !current)
          throw new DomainError(409, "AI_ACTIVATION_REQUIRED");
        return {
          ...(
            await tx.query(
              "UPDATE site_ai_settings SET autopilot_enabled=$2,autopilot_version=autopilot_version+1 WHERE site_id=$1 RETURNING *",
              [siteId, input.enabled],
            )
          ).rows[0],
          approval_current: current,
        };
      },
      true,
    );
  }
  async resume(actor: Member, conversationId: string, expectedVersion: number) {
    return memberTx(
      this.pool,
      actor,
      async (tx) => {
        const c = (
          await tx.query("SELECT * FROM conversations WHERE id=$1 FOR UPDATE", [
            conversationId,
          ])
        ).rows[0];
        if (!c) throw new DomainError(404, "NOT_FOUND");
        if (c.version !== expectedVersion)
          throw new DomainError(409, "VERSION_CONFLICT");
        const settings = (
          await tx.query("SELECT * FROM site_ai_settings WHERE site_id=$1", [
            c.site_id,
          ])
        ).rows[0];
        if (
          !settings?.autopilot_enabled ||
          !(await this.currentApproval(tx, settings))
        )
          throw new DomainError(409, "AI_ACTIVATION_REQUIRED");
        if (!["open", "pending"].includes(c.status))
          throw new DomainError(409, "CONVERSATION_CLOSED");
        const eligible = (
          await tx.query(
            "SELECT 1 FROM visitors v JOIN sites s ON s.id=v.site_id WHERE v.id=$1 AND v.deleted_at IS NULL AND v.blocked_at IS NULL AND s.state='active'",
            [c.visitor_id],
          )
        ).rows.length;
        if (!eligible) throw new DomainError(404, "NOT_FOUND");
        const resumed = (
          await tx.query(
            "UPDATE conversations SET handling_mode='ai_active',assignee_id=NULL,handling_version=handling_version+1,version=version+1,ai_clarification_count=0 WHERE id=$1 RETURNING *",
            [c.id],
          )
        ).rows[0];
        return lifecycleEvent(tx, resumed, "conversation.ai_resumed", {
          handling_mode: "ai_active",
        });
      },
      true,
    );
  }
  async advanceActivation(workspaceId: string) {
    const id = await withTenant(this.pool, workspaceId, async (tx) => {
      await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        workspaceId,
      ]);
      const existing = (
        await tx.query(
          "SELECT id FROM ai_runs WHERE execution_kind='activation' AND state IN('queued','reserving','running') LIMIT 1",
        )
      ).rows[0];
      if (existing) return existing.id;
      const item = (
        await tx.query(
          "SELECT c.*,s.requested_by,s.snapshot_sha256,s.identity FROM ai_activation_cases c JOIN ai_activation_suites s ON s.id=c.suite_id WHERE c.state='pending' AND s.state='running' ORDER BY s.created_at,c.ordinal LIMIT 1 FOR UPDATE OF c",
        )
      ).rows[0];
      if (!item) return;
      const config = (
        await tx.query("SELECT * FROM site_ai_settings WHERE site_id=$1", [
          item.site_id,
        ])
      ).rows[0];
      const member = (
        await tx.query("SELECT state,role FROM memberships WHERE id=$1", [
          item.requested_by,
        ])
      ).rows[0];
      if (
        member?.state !== "active" ||
        !["admin", "owner"].includes(member.role) ||
        item.snapshot_sha256 !==
          (await activationSnapshot(
            tx,
            item.site_id,
            pinnedIdentity(this.provider(workspaceId, config.provider)),
          ))
      ) {
        await tx.query(
          "UPDATE ai_activation_suites SET state='failed' WHERE id=$1",
          [item.suite_id],
        );
        await tx.query(
          "DELETE FROM scheduler_due WHERE kind='ai.activation' AND ref_id=$1",
          [item.suite_id],
        );
        return;
      }
      const run = (
        await tx.query(
          "INSERT INTO ai_runs(workspace_id,site_id,conversation_id,requested_by,request_key,provider,trigger_seq,handling_version,knowledge_version,execution_kind,activation_question,activation_snapshot_sha256,provider_identity) VALUES($1,$2,NULL,$3,$4,$5,0,0,$6,'activation',$7,$8,$9) RETURNING *",
          [
            workspaceId,
            item.site_id,
            item.requested_by,
            item.id,
            config.provider,
            config.knowledge_version,
            item.question,
            item.snapshot_sha256,
            item.identity,
          ],
        )
      ).rows[0];
      await tx.query(
        "UPDATE ai_activation_cases SET run_id=$2,state='queued' WHERE id=$1",
        [item.id, run.id],
      );
      await tx.query(
        "INSERT INTO scheduler_due(workspace_id,kind,ref_id,due_at) VALUES($1,'ai.run',$2,now()),($1,'ai.watchdog',$2,$3)",
        [workspaceId, run.id, run.deadline_at],
      );
      return run.id;
    });
    if (id) await this.execute(workspaceId, id);
    await withTenant(this.pool, workspaceId, (tx) => this.finishActivation(tx));
  }
  private async finishActivation(tx: TenantTx) {
    const rows = (
      await tx.query(
        "SELECT c.id,r.* FROM ai_activation_cases c JOIN ai_runs r ON r.id=c.run_id WHERE c.state='queued' AND r.state NOT IN('queued','reserving','running')",
      )
    ).rows;
    for (const r of rows) {
      const sha =
        r.state === "succeeded"
          ? digest({
              answer: r.answer,
              citation_ids: r.citation_ids,
              handoff: r.handoff,
              snapshot: r.activation_snapshot_sha256,
            })
          : null;
      await tx.query(
        "UPDATE ai_activation_cases SET state=$2,answer_sha256=$3 WHERE run_id=$1",
        [r.id, r.state === "succeeded" ? "succeeded" : "failed", sha],
      );
    }
    const suites = (
      await tx.query(
        "UPDATE ai_activation_suites s SET state=CASE WHEN EXISTS(SELECT 1 FROM ai_activation_cases c WHERE c.suite_id=s.id AND c.state='failed') THEN 'failed' ELSE 'completed' END WHERE s.state='running' AND NOT EXISTS(SELECT 1 FROM ai_activation_cases c WHERE c.suite_id=s.id AND c.state IN('pending','queued')) RETURNING id",
      )
    ).rows;
    for (const s of suites)
      await tx.query(
        "DELETE FROM scheduler_due WHERE kind='ai.activation' AND ref_id=$1",
        [s.id],
      );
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
            "UPDATE site_ai_settings SET provider=$2,enabled=$3,call_limit=$4,approved_snapshot_sha256=CASE WHEN provider IS DISTINCT FROM $2 OR call_limit IS DISTINCT FROM $4 THEN NULL ELSE approved_snapshot_sha256 END,autopilot_version=autopilot_version+1 WHERE site_id=$1 RETURNING *",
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
      const gate = (
        await tx.query("SELECT * FROM site_ai_settings WHERE site_id=$1", [
          siteId,
        ])
      ).rows[0];
      return {
        approval_current: await this.currentApproval(tx, gate),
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
              "SELECT ((SELECT count(*) FROM ai_call_ledger WHERE state IN('reserved','unknown'))+COALESCE((SELECT sum(pending_calls) FROM privacy_call_totals),0)) AS count",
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
      const totals = (
        await tx.query(
          "SELECT COALESCE(sum(used_calls),0) AS used_calls, COALESCE(sum(pending_calls),0) AS pending_calls FROM privacy_call_totals",
        )
      ).rows[0];
      const by = new Map<string, number>(
        counts.map((row: { state: string; count: number }) => [
          row.state,
          Number(row.count),
        ]),
      );
      const pending = Number(totals.pending_calls);
      const consumed = Number(totals.used_calls) - pending;
      by.set("unknown", (by.get("unknown") ?? 0) + pending);
      by.set("used", (by.get("used") ?? 0) + consumed);
      const merged = [...by.entries()]
        .filter(([, count]) => count !== 0)
        .map(([state, count]) => ({ state, count }))
        .sort((a, b) => (a.state < b.state ? -1 : a.state > b.state ? 1 : 0));
      const unresolved = (
        await tx.query(
          `SELECT id,site_id,created_at,error_code,funding,usage_state FROM (
             SELECT r.id,r.site_id,r.created_at,r.error_code,u.funding,u.state AS usage_state
             FROM ai_runs r
             JOIN ai_call_ledger c ON c.run_id=r.id AND c.workspace_id=r.workspace_id
             LEFT JOIN ai_usage_reservations u ON u.run_id=r.id AND u.workspace_id=r.workspace_id
             WHERE c.state='unknown'
             UNION
             SELECT id,site_id,created_at,error_code,funding,usage_state
             FROM privacy_ai_disabled_unresolved($1,$2)
           ) q ORDER BY created_at,id LIMIT 20`,
          [actor.membershipId, actor.userId],
        )
      ).rows;
      const role = (
        await tx.query(
          "SELECT role FROM memberships WHERE id=$1 AND user_id=$2 AND state='active'",
          [actor.membershipId, actor.userId],
        )
      ).rows[0]?.role;
      const anonymous_unresolved =
        role === "owner"
          ? (
              await tx.query(
                "SELECT id,funding,state,amount_micros,call_pending FROM privacy_financial_records WHERE state IN('reserved','unknown') OR call_pending ORDER BY created_at,id LIMIT 20",
              )
            ).rows
          : [];
      return {
        counts: merged,
        pending_limit: 5,
        unresolved,
        anonymous_unresolved,
      };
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
          if (!run) {
            const gate = (
              await tx.query(
                "SELECT privacy_ai_disabled_resolve_unpriced($1,$2,$3,$4,$5) AS status",
                [
                  id,
                  current.membershipId,
                  current.userId,
                  input.proof,
                  input.reason,
                ],
              )
            ).rows[0].status;
            if (gate === "idempotent" || gate === "resolved")
              return { resolved: true };
            if (gate === "conflict")
              throw new DomainError(409, "USAGE_RESERVATION_CONFLICT");
            if (gate === "invalid")
              throw new DomainError(422, "INVALID_USAGE_RESOLUTION");
            throw new DomainError(404, "NOT_FOUND");
          }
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
  async reconcileAnonymous(
    actor: Member,
    financialId: string,
    input: Parameters<UsageBudgetService["reconcileAnonymous"]>[3],
  ) {
    return memberTx(
      this.pool,
      actor,
      (tx, current) =>
        this.budget.reconcileAnonymous(tx, current, financialId, input),
      true,
    );
  }
  async request(
    actor: Member,
    conversationId: string,
    key: string,
    options?: AIRequestOptions,
  ) {
    const selection = this.requestOptions(options);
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
        if (existing) {
          if (
            existing.purpose !== selection.purpose ||
            existing.selected_message_id !== (selection.message_id ?? null) ||
            existing.target_locale !== (selection.target_locale ?? null)
          )
            throw new DomainError(409, "IDEMPOTENCY_CONFLICT");
          return this.visibleRun(tx, existing);
        }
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
                "SELECT ((SELECT count(*) FROM ai_call_ledger WHERE state IN('reserved','unknown'))+COALESCE((SELECT sum(pending_calls) FROM privacy_call_totals),0)) AS count",
              )
            ).rows[0].count,
          ) >= 5
        )
          throw new DomainError(409, "AI_PENDING_LIMIT");
        if (
          (
            await tx.query(
              "SELECT 1 FROM ai_runs WHERE conversation_id=$1 AND state IN('queued','reserving','running')",
              [conversationId],
            )
          ).rows.length
        )
          throw new DomainError(409, "AI_RUN_ACTIVE");
        if (
          Number(
            (
              await tx.query(
                "SELECT count(*)FROM ai_runs WHERE conversation_id=$1 AND started_at>now()-interval'10 minutes'",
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
                "SELECT ((SELECT count(*) FROM ai_call_ledger WHERE site_id=$1 AND period=date_trunc('month',now() AT TIME ZONE 'UTC')::date AND state<>'released')+COALESCE((SELECT sum(used_calls) FROM privacy_call_totals WHERE site_id=$1 AND period=date_trunc('month',now() AT TIME ZONE 'UTC')::date),0)) AS count",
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
        const selected = selection.message_id
          ? (
              await tx.query(
                "SELECT body FROM messages WHERE conversation_id=$1 AND id=$2 AND visibility='public'",
                [conv.id, selection.message_id],
              )
            ).rows[0]
          : undefined;
        if (selection.message_id && !selected)
          throw new DomainError(404, "NOT_FOUND");
        const run = (
          await tx.query(
            "INSERT INTO ai_runs(workspace_id,site_id,conversation_id,request_key,requested_by,provider,trigger_seq,handling_version,knowledge_version,purpose,selected_message_id,selected_text,target_locale,history_seq)VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)RETURNING *",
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
              selection.purpose,
              selection.message_id ?? null,
              selected?.body ?? null,
              selection.target_locale ?? null,
              String(BigInt(conv.next_seq) - 1n),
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
        await tx.query("UPDATE ai_runs SET provider_identity=$2 WHERE id=$1", [
          run.id,
          pinnedIdentity(provider),
        ]);
        return this.projection(run);
      },
      true,
    );
  }
  private requestOptions(
    options: AIRequestOptions | undefined,
  ): AIRequestOptions & { purpose: NonNullable<AIRequestOptions["purpose"]> } {
    if (
      options !== undefined &&
      (!options ||
        typeof options !== "object" ||
        Array.isArray(options) ||
        Object.keys(options).some(
          (key) => !["purpose", "message_id", "target_locale"].includes(key),
        ))
    )
      throw new DomainError(422, "INVALID_AI_OPTIONS");
    const purpose = options?.purpose === undefined ? "draft" : options.purpose;
    const message_id = options?.message_id;
    const target_locale = options?.target_locale;
    const transform = purpose === "rephrase" || purpose === "translate";
    if (
      !(["draft", "rephrase", "translate", "summary"] as string[]).includes(
        purpose,
      ) ||
      (transform
        ? typeof message_id !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            message_id,
          )
        : message_id !== undefined) ||
      (purpose === "translate"
        ? !["en", "ru"].includes(target_locale ?? "")
        : target_locale !== undefined)
    )
      throw new DomainError(422, "INVALID_AI_OPTIONS");
    return {
      purpose,
      ...(message_id ? { message_id: message_id.toLowerCase() } : {}),
      ...(target_locale ? { target_locale } : {}),
    };
  }
  private projection(row: any) {
    const { lease_token, effect_lease, selected_text, ...publicRow } = row;
    return publicRow;
  }
  async get(actor: Member, id: string) {
    return memberTx(this.pool, actor, async (tx, current) => {
      const row = (
        await tx.query(
          "SELECT r.*,u.state AS usage_state FROM ai_runs r LEFT JOIN ai_usage_reservations u ON u.run_id=r.id AND u.workspace_id=r.workspace_id WHERE r.id=$1",
          [id],
        )
      ).rows[0];
      if (row?.execution_kind === "activation")
        throw new DomainError(404, "NOT_FOUND");
      if (row) return this.visibleRun(tx, row);
      const held = (
        await tx.query("SELECT * FROM privacy_ai_disabled_status($1,$2,$3)", [
          id,
          current.membershipId,
          current.userId,
        ])
      ).rows[0];
      if (!held) throw new DomainError(404, "NOT_FOUND");
      return {
        id: held.id,
        state: "suppressed",
        answer: null,
        citation_ids: [],
        citations: [],
        error_code: held.error_code,
        usage_state: held.usage_state,
        finished_at: held.finished_at,
        created_at: held.created_at,
        execution_kind: held.execution_kind,
      };
    });
  }
  private unpricedLedger(
    priced: boolean,
    errorCode: string | null,
    generatedInvoked: boolean,
  ) {
    if (priced) return null;
    if (
      !generatedInvoked ||
      errorCode === "BUSY" ||
      errorCode === "AUTH_UNAVAILABLE" ||
      errorCode === "INPUT_LIMIT"
    )
      return "released";
    if (!errorCode) return "used";
    return "unknown";
  }
  private async completeDisabled(
    tx: TenantTx,
    id: string,
    lease: string,
    intent: AccountingIntent,
    errorCode: string | null,
    priced: boolean,
    generatedInvoked: boolean,
  ) {
    const done = (
      await tx.query(
        "SELECT privacy_ai_disabled_completion($1,$2,$3,$4,$5,true,$6) AS ok",
        [
          id,
          lease,
          intent.kind,
          intent.payload,
          errorCode,
          this.unpricedLedger(priced, errorCode, generatedInvoked),
        ],
      )
    ).rows[0].ok;
    return Boolean(done);
  }
  private async visibleRun(tx: TenantTx, row: any) {
    const visible = await tx.query(
      `SELECT 1 FROM conversations c
       JOIN visitors v ON v.workspace_id=c.workspace_id AND v.site_id=c.site_id AND v.id=c.visitor_id
       JOIN sites s ON s.workspace_id=c.workspace_id AND s.id=c.site_id
       JOIN workspaces w ON w.id=c.workspace_id
       WHERE c.id=$1 AND c.workspace_id=$2 AND v.deleted_at IS NULL
         AND s.state='active' AND w.lifecycle='active'`,
      [row.conversation_id, tx.workspaceId],
    );
    if (!visible.rowCount) throw new DomainError(404, "NOT_FOUND");
    if (row.state === "succeeded" && !(await this.lock(tx, row)))
      return this.projection({
        ...row,
        state: "suppressed",
        answer: null,
        citation_ids: [],
        citations: [],
      });
    const citations =
      row.state === "succeeded"
        ? (
            await tx.query(
              "SELECT chunk_id,source_id,source_version_id,source_version,title FROM ai_run_sources WHERE run_id=$1 AND chunk_id=ANY($2::uuid[]) ORDER BY ordinal",
              [row.id, row.citation_ids],
            )
          ).rows
        : [];
    return this.projection({ ...row, citations });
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
    if (run.execution_kind === "activation") {
      const identity = pinnedIdentity(
        this.provider(tx.workspaceId, run.provider),
      );
      const admin = (
        await tx.query("SELECT role FROM memberships WHERE id=$1", [
          run.requested_by,
        ])
      ).rows[0];
      return (
        workspace?.lifecycle === "active" &&
        site?.state === "active" &&
        requester?.state === "active" &&
        ["admin", "owner"].includes(admin?.role) &&
        settings &&
        settings.provider === run.provider &&
        run.activation_snapshot_sha256 ===
          (await activationSnapshot(tx, run.site_id, identity))
      );
    }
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
    let knowledgeValid = true;
    if (
      run.purpose === "draft" &&
      settings?.knowledge_version !== run.knowledge_version
    ) {
      if (["queued", "reserving"].includes(run.state)) knowledgeValid = false;
      else {
        const provenance = (
          await tx.query(
            `SELECT count(*)::int AS total,count(*) FILTER(WHERE s.published AND s.state='ready' AND s.current_version_id=p.source_version_id AND v.state='ready')::int AS valid
           FROM ai_run_sources p
           LEFT JOIN knowledge_sources s ON s.workspace_id=p.workspace_id AND s.site_id=p.site_id AND s.id=p.source_id
           LEFT JOIN knowledge_source_versions v ON v.workspace_id=p.workspace_id AND v.site_id=p.site_id AND v.source_id=p.source_id AND v.id=p.source_version_id
           WHERE p.run_id=$1`,
            [run.id],
          )
        ).rows[0];
        knowledgeValid =
          provenance.total > 0 && provenance.total === provenance.valid;
      }
    }
    let lifecycleValid =
      !run.provider_identity ||
      digest(run.provider_identity) ===
        digest(pinnedIdentity(this.provider(tx.workspaceId, run.provider)));
    if (run.execution_kind === "autopilot") {
      lifecycleValid =
        conv?.handling_mode === "ai_active" &&
        settings?.autopilot_enabled &&
        run.runtime_config &&
        digest(run.runtime_config) ===
          digest(await runtimeConfig(tx, run.site_id)) &&
        settings.approved_snapshot_sha256 === run.activation_snapshot_sha256 &&
        digest(run.provider_identity) ===
          digest(pinnedIdentity(this.provider(tx.workspaceId, run.provider)));
      if (["queued", "reserving"].includes(run.state))
        lifecycleValid =
          lifecycleValid && (await this.currentApproval(tx, settings));
    }
    return Boolean(
      lifecycleValid &&
        conv &&
        visitor &&
        workspace?.lifecycle === "active" &&
        site?.state === "active" &&
        requester?.state === "active" &&
        !visitor.deleted_at &&
        !visitor.blocked_at &&
        ["open", "pending"].includes(conv.status) &&
        (run.execution_kind === "autopilot" || settings?.enabled) &&
        settings.provider === run.provider &&
        knowledgeValid &&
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
      await tx.query(
        "UPDATE ai_call_ledger SET state=$2 WHERE run_id=$1 AND state IN('reserved','unknown')",
        [
          id,
          intent.kind === "settle"
            ? "used"
            : intent.kind === "release"
              ? "released"
              : "unknown",
        ],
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
  private async deferGenerationCompletion(
    workspaceId: string,
    id: string,
    lease: string,
    intent: AccountingIntent,
    errorCode: string | null,
    priced: boolean,
    invoked: boolean,
  ) {
    const completion: GenerationCompletion = {
      workspaceId,
      id,
      lease,
      intent,
      errorCode,
      priced,
      invoked,
      persisted: false,
      busy: false,
    };
    this.generationCompletions.set(id, completion);
    await this.flushGenerationCompletion(completion);
  }
  private async flushGenerationCompletion(completion: GenerationCompletion) {
    if (completion.busy) return;
    completion.busy = true;
    try {
      if (!completion.persisted) {
        const stored = await withTenant(
          this.pool,
          completion.workspaceId,
          async (tx) => {
            await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
              completion.workspaceId,
            ]);
            const run = (
              await tx.query(
                "SELECT id FROM ai_runs WHERE id=$1 AND effect_lease=$2 FOR UPDATE",
                [completion.id, completion.lease],
              )
            ).rows[0];
            if (!run) {
              if (!completion.intent) return false;
              return this.completeDisabled(
                tx,
                completion.id,
                completion.lease,
                completion.intent,
                completion.errorCode,
                completion.priced,
                completion.invoked,
              );
            }
            await tx.query(
              "UPDATE ai_runs SET generation_finished_at=COALESCE(generation_finished_at,now()) WHERE id=$1",
              [completion.id],
            );
            if (completion.intent)
              await this.usageIntent(tx, completion.id, completion.intent);
            await tx.query(
              "INSERT INTO scheduler_due(workspace_id,kind,ref_id,due_at) VALUES($1,'ai.finish',$2,now()) ON CONFLICT(workspace_id,kind,ref_id) DO NOTHING",
              [completion.workspaceId, completion.id],
            );
            return true;
          },
        );
        if (!stored) {
          this.generationCompletions.delete(completion.id);
          return;
        }
        completion.persisted = true;
      }
      await this.finishGeneration(completion.workspaceId, completion.id);
      await this.reconcileUsage(completion.workspaceId, completion.id);
      this.generationCompletions.delete(completion.id);
    } catch {
      // Before persistence, retain an owned retry; afterward ai.finish and usage
      // intents recover independently after restart. An outage is never unhandled.
    } finally {
      completion.busy = false;
    }
  }
  private async reconcileGenerationCompletions(jobs: Pool) {
    for (const completion of this.generationCompletions.values())
      await this.flushGenerationCompletion(completion);
    const due = (
      await jobs.query("SELECT * FROM due_ai_lifecycle('ai.finish',100)")
    ).rows;
    for (const item of due) {
      try {
        await this.finishGeneration(item.workspace_id, item.ref_id);
      } catch {
        /* durable due row remains for the next tick */
      }
    }
  }
  private admissionGeneration(run: any) {
    return digest({
      trigger: run.trigger_seq,
      fence: run.handling_version,
      knowledge: run.knowledge_version,
      provider: run.provider,
      identity: run.provider_identity,
      config: run.runtime_config,
      approval: run.activation_snapshot_sha256,
      requester: run.requested_by,
      notBefore: new Date(run.not_before).toISOString(),
      deadline: new Date(run.deadline_at).toISOString(),
    });
  }
  private async admitExecution(workspaceId: string, id: string) {
    let examined: any;
    try {
      return await withTenant(this.pool, workspaceId, async (tx) => {
        let run = (
          await tx.query(
            "SELECT * FROM ai_runs WHERE id=$1 AND state='queued' AND not_before<=now()",
            [id],
          )
        ).rows[0];
        if (!run) return false;
        examined = run;
        const provider = this.provider(workspaceId, run.provider);
        const meta = provider && this.metadata(provider);
        const ledger = (
          await tx.query("SELECT 1 FROM ai_call_ledger WHERE run_id=$1", [id])
        ).rows[0];
        let accounting:
          | { ctx: LockedUsageContext; policy_version: string }
          | undefined;
        if (!ledger && meta?.accounting === "priced") {
          const discovered = await this.budget.discoverAccounts(tx, {
            siteId: run.site_id,
            funding: meta.funding,
          });
          accounting = {
            ctx: await this.budget.lockUsageAccounts(
              tx,
              discovered.account_ids,
            ),
            policy_version: discovered.policy_version,
          };
        }
        await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
          workspaceId,
        ]);
        const current = (
          await tx.query(
            "SELECT * FROM ai_runs WHERE id=$1 AND state='queued' AND not_before<=clock_timestamp()",
            [id],
          )
        ).rows[0];
        if (
          !current ||
          current.site_id !== run.site_id ||
          current.provider !== run.provider ||
          digest(current.provider_identity) !== digest(run.provider_identity)
        )
          return false;
        run = current;
        examined = current;
        if (
          (
            await tx.query(
              "SELECT 1 FROM ai_runs WHERE conversation_id=$1 AND id<>$2 AND ((state IN('running','reserving')) OR (started_at IS NOT NULL AND generation_finished_at IS NULL))",
              [run.conversation_id, id],
            )
          ).rows.length
        )
          return false;
        if (
          !(await tx.query("SELECT claim_ai_execution($1) AS ok", [id])).rows[0]
            .ok
        )
          return false;
        if (!(await this.lock(tx, run)))
          throw new DomainError(409, "AI_CONTEXT_CHANGED");
        if (
          run.conversation_id &&
          Number(
            (
              await tx.query(
                "SELECT count(*) AS n FROM ai_runs WHERE conversation_id=$1 AND started_at>now()-interval'10 minutes'",
                [run.conversation_id],
              )
            ).rows[0].n,
          ) >= 5
        )
          throw new DomainError(429, "AI_RATE_LIMIT");
        if (!ledger) {
          const config = (
            await tx.query("SELECT * FROM site_ai_settings WHERE site_id=$1", [
              run.site_id,
            ])
          ).rows[0];
          if (!provider) throw new DomainError(409, "AI_PROVIDER_UNAVAILABLE");
          if (
            Number(
              (
                await tx.query(
                  "SELECT ((SELECT count(*) FROM ai_call_ledger WHERE state IN('reserved','unknown'))+COALESCE((SELECT sum(pending_calls) FROM privacy_call_totals),0)) AS n",
                )
              ).rows[0].n,
            ) >= 5
          )
            throw new DomainError(409, "AI_PENDING_LIMIT");
          if (
            Number(
              (
                await tx.query(
                  "SELECT ((SELECT count(*) FROM ai_call_ledger WHERE site_id=$1 AND period=date_trunc('month',now() AT TIME ZONE 'UTC')::date AND state<>'released')+COALESCE((SELECT sum(used_calls) FROM privacy_call_totals WHERE site_id=$1 AND period=date_trunc('month',now() AT TIME ZONE 'UTC')::date),0)) AS n",
                  [run.site_id],
                )
              ).rows[0].n,
            ) >= config.call_limit
          )
            throw new DomainError(409, "AI_CALL_LIMIT");
          if (accounting && meta?.accounting === "priced")
            await this.budget.reserveUsage(
              accounting.ctx,
              id,
              {
                price: meta.price,
                input_tokens: meta.price.max_input_tokens,
                output_tokens: meta.price.max_output_tokens,
                reasoning_tokens: meta.price.max_reasoning_tokens,
                attempts: meta.price.max_attempts,
              },
              {
                siteId: run.site_id,
                funding: meta.funding,
                policy_version: accounting.policy_version,
              },
            );
          await tx.query(
            "INSERT INTO ai_call_ledger(workspace_id,site_id,run_id) VALUES($1,$2,$3)",
            [workspaceId, run.site_id, id],
          );
        }
        await tx.query("UPDATE ai_runs SET state='reserving' WHERE id=$1", [
          id,
        ]);
        return true;
      });
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      await withTenant(this.pool, workspaceId, async (tx) => {
        await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
          workspaceId,
        ]);
        const r = (
          await tx.query(
            "SELECT * FROM ai_runs WHERE id=$1 AND state='queued'",
            [id],
          )
        ).rows[0];
        if (
          !r ||
          !examined ||
          this.admissionGeneration(r) !== this.admissionGeneration(examined)
        )
          return;
        if (r.execution_kind === "autopilot")
          await handoffAutopilot(
            tx,
            r.conversation_id,
            error.code,
            r.handling_version,
          );
        await tx.query(
          "UPDATE ai_runs SET state=CASE WHEN $2='AI_CONTEXT_CHANGED' THEN 'suppressed' ELSE 'failed' END,finished_at=now(),error_code=$2 WHERE id=$1",
          [id, error.code],
        );
        await this.usageIntent(tx, id, {
          kind: "release",
          payload: { proof: "NOT_STARTED" },
        });
        await tx.query(
          "UPDATE ai_call_ledger SET state='released' WHERE run_id=$1 AND NOT EXISTS(SELECT 1 FROM ai_usage_reservations WHERE run_id=$1)",
          [id],
        );
        await tx.query(
          "DELETE FROM scheduler_due WHERE ref_id=$1 AND kind IN('ai.run','ai.watchdog')",
          [id],
        );
        await tx.query("SELECT release_ai_execution($1)", [id]);
      });
      await this.reconcileUsage(workspaceId, id);
      return false;
    }
  }
  async watchdog(jobs: Pool) {
    if (this.stopping) return;
    for (const [id, call] of this.activeCalls) {
      const valid = await withTenant(
        this.pool,
        call.workspaceId,
        async (tx) => {
          const run = (
            await tx.query("SELECT * FROM ai_runs WHERE id=$1", [id])
          ).rows[0];
          return run && run.state === "running" && (await this.lock(tx, run));
        },
      );
      if (!valid) call.controller.abort();
    }
    const due = (
      await jobs.query("SELECT * FROM due_ai_lifecycle('ai.watchdog',500)")
    ).rows;
    for (const workspace of new Set<string>(due.map((x) => x.workspace_id)))
      await this.expire(workspace);
  }

  async execute(workspaceId: string, id: string) {
    if (!(await this.admitExecution(workspaceId, id))) return;
    const claim = await withTenant(this.pool, workspaceId, async (tx) => {
      // Publication locks never acquire budget accounts; accounting has its own transaction.
      await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        workspaceId,
      ]);
      const run = (
        await tx.query(
          "SELECT * FROM ai_runs WHERE id=$1 AND state='reserving'",
          [id],
        )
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
        if (run.execution_kind === "autopilot")
          await handoffAutopilot(
            tx,
            run.conversation_id,
            "AI_CONTEXT_CHANGED",
            run.handling_version,
          );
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
      const rows =
        run.execution_kind === "activation"
          ? []
          : run.purpose === "rephrase" || run.purpose === "translate"
            ? []
            : (
                await tx.query(
                  "SELECT sender_kind,body FROM messages WHERE conversation_id=$1 AND visibility='public'AND seq<=$2 ORDER BY seq DESC LIMIT 30",
                  [
                    run.conversation_id,
                    run.purpose === "summary"
                      ? run.history_seq
                      : run.trigger_seq,
                  ],
                )
              ).rows.reverse();
      const question =
        run.execution_kind === "activation"
          ? run.activation_question
          : run.purpose === "draft"
            ? (rows.filter((x) => x.sender_kind === "visitor").at(-1)?.body ??
              "")
            : "";
      const sources =
        run.purpose === "draft"
          ? await retrieve(tx, run.site_id, question, site.default_locale)
          : [];
      if (run.execution_kind === "autopilot" && !sources.length) {
        await handoffAutopilot(
          tx,
          run.conversation_id,
          "NO_SOURCES",
          run.handling_version,
        );
        await tx.query(
          "UPDATE ai_runs SET state='suppressed',finished_at=now(),error_code='NO_SOURCES' WHERE id=$1",
          [id],
        );
        await this.usageIntent(tx, id, {
          kind: "release",
          payload: { proof: "NOT_STARTED" },
        });
        if (!reservation)
          await tx.query(
            "UPDATE ai_call_ledger SET state='released' WHERE run_id=$1",
            [id],
          );
        await tx.query(
          "DELETE FROM scheduler_due WHERE ref_id=$1 AND kind IN('ai.run','ai.watchdog')",
          [id],
        );
        return;
      }
      for (const [ordinal, source] of sources.entries())
        await tx.query(
          "INSERT INTO ai_run_sources(workspace_id,site_id,run_id,chunk_id,source_id,source_version_id,source_version,title,ordinal)VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
          [
            tx.workspaceId,
            run.site_id,
            run.id,
            source.id,
            source.source_id,
            source.source_version_id,
            source.source_version,
            source.title,
            ordinal,
          ],
        );
      const history: GenerateInput["messages"] = [];
      let historyBytes = 0;
      for (const message of [...rows].reverse()) {
        const text = utf8Prefix(
          message.body,
          Math.max(0, 10000 - historyBytes),
        );
        if (!text) break;
        historyBytes += Buffer.byteLength(text);
        history.unshift({ sender: message.sender_kind, text });
      }
      const lease = randomUUID();
      await tx.query(
        "UPDATE ai_runs SET state='running',lease_token=$2,effect_lease=$2,started_at=now() WHERE id=$1",
        [id, lease],
      );
      return {
        run,
        lease,
        provider: provider!,
        price: reservation?.snapshot as PriceSnapshot | undefined,
        upperCostMicros: reservation?.upper_cost_micros as string | undefined,
        input: {
          purpose: run.purpose,
          locale: site.default_locale,
          ...(run.selected_text !== null
            ? { selected_text: run.selected_text }
            : {}),
          ...(run.target_locale !== null
            ? { target_locale: run.target_locale }
            : {}),
          question,
          messages: history,
          sources: sources.map((source) => ({
            id: source.id,
            text: source.text,
          })),
        } as GenerateInput,
      };
    });
    if (!claim) {
      await withTenant(this.pool, workspaceId, (tx) =>
        tx.query("SELECT release_ai_execution($1)", [id]),
      );
      await this.reconcileUsage(workspaceId, id);
      return;
    }
    let result: GeneratedReply | undefined, errorCode: string | undefined;
    const controller = new AbortController(),
      remaining = new Date(claim.run.deadline_at).getTime() - Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generatedSettled = false,
      generatedInvoked = false;
    let timedOut = false;
    let completionTask: Promise<void> | undefined;
    const rememberCompletion = (
      intent: AccountingIntent,
      errorCode: string | null,
      invoked: boolean,
    ) => {
      // Registration happens synchronously before this first persistence attempt.
      // The owned record survives failure of either completion or terminal writes.
      const task = this.deferGenerationCompletion(
        workspaceId,
        id,
        claim.lease,
        intent,
        errorCode,
        Boolean(claim.price),
        invoked,
      )
        .catch(() => {})
        .finally(() => this.lateSettlements.delete(task));
      completionTask = task;
      this.lateSettlements.add(task);
    };
    this.controllers.add(controller);
    this.activeCalls.set(id, { workspaceId, controller });
    try {
      const provider = claim.provider;
      if (!provider) throw new AIProviderError("AUTH_UNAVAILABLE");
      if (remaining <= 0) throw new AIProviderError("TIMEOUT");
      generatedInvoked = true;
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
          generatedSettled = true;
          rememberCompletion(
            this.intent(claim.price, value, undefined),
            null,
            true,
          );
        },
        (error) => {
          generatedSettled = true;
          const code =
            error instanceof AIProviderError ? error.code : "PROVIDER_FAILED";
          rememberCompletion(
            this.intent(claim.price, undefined, code),
            code,
            true,
          );
        },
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
        (result.clarification !== undefined &&
          typeof result.clarification !== "boolean") ||
        (!result.handoff &&
          (!result.answer.trim() ||
            (claim.run.purpose === "draft" && !result.citation_ids.length)))
      )
        throw new AIProviderError("INVALID_OUTPUT");
    } catch (error) {
      if (!timedOut) generatedSettled = true;
      errorCode =
        error instanceof AIProviderError ? error.code : "PROVIDER_FAILED";
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
      this.activeCalls.delete(id);
    }
    if (!completionTask && (generatedSettled || !generatedInvoked))
      rememberCompletion(
        generatedInvoked
          ? this.intent(claim.price, result, errorCode)
          : { kind: "release", payload: { proof: "NOT_STARTED" } },
        errorCode ?? null,
        generatedInvoked,
      );
    await completionTask;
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
        if (!run) {
          // Timeout with the provider still unresolved keeps the slot and the
          // running row. The provider promise completes through flush later.
          if (!(generatedSettled || !generatedInvoked)) return;
          const accepted = await this.completeDisabled(
            tx,
            id,
            claim.lease,
            generatedInvoked
              ? this.intent(claim.price, result, errorCode)
              : { kind: "release", payload: { proof: "NOT_STARTED" } },
            errorCode ?? null,
            Boolean(claim.price),
            generatedInvoked,
          );
          if (
            accepted &&
            claim.run.execution_kind === "autopilot" &&
            claim.run.conversation_id
          )
            await handoffAutopilot(
              tx,
              claim.run.conversation_id,
              errorCode ?? "PROVIDER_HANDOFF",
              claim.run.handling_version,
            );
          return;
        }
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
        const intent: AccountingIntent = generatedInvoked
          ? this.intent(claim.price, result, errorCode)
          : { kind: "release", payload: { proof: "NOT_STARTED" } };
        if (
          run.execution_kind === "autopilot" &&
          intent.kind === "unknown" &&
          intent.payload.reason === "USAGE_BOUND_EXCEEDED"
        )
          errorCode = "USAGE_BOUND_EXCEEDED";
        if (!generatedInvoked)
          await tx.query("UPDATE ai_runs SET started_at=NULL WHERE id=$1", [
            id,
          ]);
        await this.usageIntent(tx, id, intent);
        if (generatedSettled || !generatedInvoked) {
          await tx.query(
            "UPDATE ai_runs SET generation_finished_at=now() WHERE id=$1",
            [id],
          );
          await tx.query("SELECT release_ai_execution($1)", [id]);
        }
        const unknownUsage = Boolean(claim.price && intent.kind === "unknown");
        const noCall =
          !generatedInvoked ||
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
        if (run.execution_kind === "autopilot") {
          if (state === "succeeded" && valid && !result!.handoff)
            await publishAutopilot(tx, run, result!);
          else
            await handoffAutopilot(
              tx,
              run.conversation_id,
              errorCode ?? "PROVIDER_HANDOFF",
              run.handling_version,
            );
        }
        // Priced terminal call states commit with monetary settlement in reconciliation.
        if (!claim.price)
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
      if (generatedSettled || !generatedInvoked)
        await this.finishGeneration(workspaceId, id);
      await withTenant(this.pool, workspaceId, (tx) =>
        this.finishActivation(tx),
      );
    } finally {
      await completionTask;
    }
  }
  private async finishGeneration(workspaceId: string, id: string) {
    await withTenant(this.pool, workspaceId, async (tx) => {
      await tx.query(
        "UPDATE ai_runs SET generation_finished_at=now() WHERE id=$1",
        [id],
      );
      await tx.query("SELECT release_ai_execution($1)", [id]);
      await tx.query(
        "DELETE FROM scheduler_due WHERE kind='ai.finish' AND ref_id=$1",
        [id],
      );
      // The followup already owns a durable scheduler row; wake it without changing its deadline.
      await tx.query(
        "UPDATE scheduler_due d SET due_at=GREATEST(r.not_before,now()) FROM ai_runs r WHERE d.ref_id=r.id AND d.kind='ai.run' AND r.state='queued' AND r.conversation_id=(SELECT conversation_id FROM ai_runs WHERE id=$1)",
        [id],
      );
    });
  }
  async expire(workspaceId: string) {
    const count = await withTenant(this.pool, workspaceId, async (tx) => {
      await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        workspaceId,
      ]);
      const rows = (
        await tx.query(
          "SELECT * FROM ai_runs WHERE state IN('queued','reserving','running') AND deadline_at<=now()+CASE WHEN execution_kind='autopilot' THEN interval'1 second' ELSE interval'0 second' END ORDER BY deadline_at,id",
        )
      ).rows;
      for (const row of rows) {
        await this.lock(tx, row);
        const current = (
          await tx.query("SELECT state FROM ai_runs WHERE id=$1 FOR UPDATE", [
            row.id,
          ])
        ).rows[0];
        if (!["queued", "reserving", "running"].includes(current?.state))
          continue;
        if (row.execution_kind === "autopilot") {
          const conv = (
            await tx.query("SELECT * FROM conversations WHERE id=$1", [
              row.conversation_id,
            ])
          ).rows[0];
          if (
            conv &&
            BigInt(conv.last_ai_answered_trigger_seq ?? 0) <
              BigInt(row.trigger_seq)
          )
            await handoffAutopilot(
              tx,
              row.conversation_id,
              "TIMEOUT",
              row.handling_version,
            );
        }
        const started = Boolean(row.started_at),
          state = started ? "unknown" : "suppressed";
        await tx.query(
          "UPDATE ai_runs SET state=$2,error_code='TIMEOUT',answer=NULL,lease_token=NULL,finished_at=now() WHERE id=$1",
          [row.id, state],
        );
        await this.usageIntent(
          tx,
          row.id,
          started
            ? { kind: "unknown", payload: { reason: "TIMEOUT" } }
            : { kind: "release", payload: { proof: "NOT_STARTED" } },
        );
        await tx.query(
          "UPDATE ai_call_ledger SET state=$2 WHERE run_id=$1 AND state IN('reserved','unknown') AND NOT EXISTS(SELECT 1 FROM ai_usage_reservations WHERE run_id=$1)",
          [row.id, started ? "unknown" : "released"],
        );
        await tx.query(
          "DELETE FROM scheduler_due WHERE ref_id=$1 AND kind IN('ai.run','ai.watchdog')",
          [row.id],
        );
        if (!started)
          await tx.query("SELECT release_ai_execution($1)", [row.id]);
      }
      await this.finishActivation(tx);
      return rows.length;
    });
    return count;
  }
}
