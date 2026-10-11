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
export class AIService {
  private pending = new Map<string, Promise<void>>();
  private controllers = new Set<AbortController>();
  private stopping = false;
  async tick(jobs: Pool) {
    if (this.stopping) return;
    const due = (await jobs.query("SELECT * FROM due_jobs(100)")).rows;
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
  }

  constructor(
    private pool: Pool,
    private providers: Map<string, AIProvider>,
  ) {}
  available() {
    return [...this.providers.keys()];
  }
  async configure(
    actor: Member,
    siteId: string,
    input: { provider: string; enabled: boolean; call_limit: number },
  ) {
    if (input.enabled && !this.providers.has(input.provider))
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
        available_providers: this.available(),
        accounting: "unpriced_cli_calls",
      };
    });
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
        const conv = (
          await tx.query(
            "SELECT c.* FROM conversations c JOIN visitors v ON v.id=c.visitor_id AND v.workspace_id=c.workspace_id WHERE c.id=$1 AND v.deleted_at IS NULL AND v.blocked_at IS NULL FOR UPDATE OF c",
            [conversationId],
          )
        ).rows[0];
        if (!conv) throw new DomainError(404, "NOT_FOUND");
        if (!["open", "pending"].includes(conv.status))
          throw new DomainError(409, "CONVERSATION_CLOSED");
        await ensureAISettings(tx, conv.site_id);
        const config = (
          await tx.query(
            "SELECT * FROM site_ai_settings WHERE site_id=$1 FOR UPDATE",
            [conv.site_id],
          )
        ).rows[0];
        if (!config.enabled || !this.providers.has(config.provider))
          throw new DomainError(409, "AI_PROVIDER_UNAVAILABLE");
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
    const { lease_token, ...publicRow } = row;
    return publicRow;
  }
  async get(actor: Member, id: string) {
    return memberTx(this.pool, actor, async (tx) => {
      const row = (await tx.query("SELECT * FROM ai_runs WHERE id=$1", [id]))
        .rows[0];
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
    const conv = (
      await tx.query(
        "SELECT c.*,v.deleted_at,v.blocked_at FROM conversations c JOIN visitors v ON v.id=c.visitor_id AND v.workspace_id=c.workspace_id WHERE c.id=$1 FOR UPDATE OF c",
        [run.conversation_id],
      )
    ).rows[0];
    const settings = (
      await tx.query(
        "SELECT * FROM site_ai_settings WHERE site_id=$1 FOR UPDATE",
        [run.site_id],
      )
    ).rows[0];
    const trigger = (
      await tx.query(
        "SELECT max(seq)AS seq FROM messages WHERE conversation_id=$1 AND sender_kind='visitor'AND visibility='public'",
        [run.conversation_id],
      )
    ).rows[0].seq;
    const requester = (
      await tx.query(
        "SELECT 1 FROM memberships WHERE id=$1 AND state='active'",
        [run.requested_by],
      )
    ).rows[0];
    const site = (
      await tx.query("SELECT state FROM sites WHERE id=$1 FOR UPDATE", [
        run.site_id,
      ])
    ).rows[0];
    return Boolean(
      conv &&
        workspace?.lifecycle === "active" &&
        site?.state === "active" &&
        requester &&
        !conv.deleted_at &&
        !conv.blocked_at &&
        ["open", "pending"].includes(conv.status) &&
        settings?.enabled &&
        settings.provider === run.provider &&
        settings.knowledge_version === run.knowledge_version &&
        conv.handling_version === run.handling_version &&
        String(trigger) === String(run.trigger_seq),
    );
  }
  async execute(workspaceId: string, id: string) {
    const claim = await withTenant(this.pool, workspaceId, async (tx) => {
      // Consistent workspace -> conversation -> settings -> run locking across commands and completion.
      await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        workspaceId,
      ]);
      const run = (
        await tx.query(
          "SELECT * FROM ai_runs WHERE id=$1 AND state='queued'FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!run || !this.providers.has(run.provider)) return;
      await tx.query(
        "DELETE FROM scheduler_due WHERE kind='ai.run'AND ref_id=$1",
        [id],
      );
      const valid = await this.lock(tx, run);
      if (!valid || new Date(run.deadline_at).getTime() <= Date.now()) {
        await tx.query(
          "UPDATE ai_runs SET state='suppressed',finished_at=now()WHERE id=$1",
          [id],
        );
        await tx.query(
          "UPDATE ai_call_ledger SET state='released'WHERE run_id=$1",
          [id],
        );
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
        "UPDATE ai_runs SET state='running',lease_token=$2 WHERE id=$1",
        [id, lease],
      );
      return {
        run,
        lease,
        input: {
          locale: site.default_locale,
          question,
          messages: history,
          sources,
        } as GenerateInput,
      };
    });
    if (!claim) return;
    let result: GeneratedReply | undefined, errorCode: string | undefined;
    const controller = new AbortController(),
      remaining = new Date(claim.run.deadline_at).getTime() - Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    this.controllers.add(controller);
    try {
      const provider = this.providers.get(claim.run.provider);
      if (!provider) throw new AIProviderError("AUTH_UNAVAILABLE");
      if (remaining <= 0) throw new AIProviderError("TIMEOUT");
      result = await Promise.race([
        provider.generate(claim.input, {
          timeoutMs: remaining,
          signal: controller.signal,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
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
    await withTenant(this.pool, workspaceId, async (tx) => {
      await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        workspaceId,
      ]);
      const run = (
        await tx.query(
          "SELECT * FROM ai_runs WHERE id=$1 AND state='running'AND lease_token=$2 FOR UPDATE",
          [id, claim.lease],
        )
      ).rows[0];
      if (!run) return;
      await tx.query(
        "DELETE FROM scheduler_due WHERE kind='ai.run'AND ref_id=$1",
        [id],
      );
      const valid =
        (await this.lock(tx, run)) &&
        new Date(run.deadline_at).getTime() > Date.now();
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
      await tx.query("UPDATE ai_call_ledger SET state=$2 WHERE run_id=$1", [
        id,
        errorCode ? (noCall ? "released" : "unknown") : "used",
      ]);
      await tx.query(
        "DELETE FROM scheduler_due WHERE kind='ai.watchdog'AND ref_id=$1",
        [id],
      );
    });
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
        await tx.query("UPDATE ai_call_ledger SET state=$2 WHERE run_id=$1", [
          row.id,
          row.state === "unknown" ? "unknown" : "released",
        ]);
        await tx.query(
          "DELETE FROM scheduler_due WHERE kind IN('ai.run','ai.watchdog')AND ref_id=$1",
          [row.id],
        );
      }
      return rows.length;
    });
  }
}
