import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import { memberTx } from "../workspaces/service.js";

export type KnownGapTopic =
  | "shipping"
  | "returns"
  | "billing"
  | "account"
  | "support_hours"
  | "security"
  | "other";

const topicOrder: KnownGapTopic[] = [
  "shipping",
  "returns",
  "billing",
  "account",
  "support_hours",
  "security",
  "other",
];
// Fixed multilingual vocabulary; only a category leaves this function. This is
// classification, not a promise that arbitrary free text has been anonymized.
const rules: [KnownGapTopic, RegExp][] = [
  [
    "security",
    /(?:^| )(?:security|privacy|encryption|breach|безопасност\p{L}*|конфиденциальност\p{L}*|шифрован\p{L}*|защит\p{L}*)(?: |$)/u,
  ],
  ["returns", /(?:^| )(?:returns?|refunds?|возврат\p{L}*|вернуть)(?: |$)/u],
  [
    "shipping",
    /(?:^| )(?:shipping|ship|delivery|deliver|tracking|достав\p{L}*|отправ\p{L}*|посыл\p{L}*)(?: |$)/u,
  ],
  [
    "billing",
    /(?:^| )(?:billing|bills?|invoices?|payments?|charges?|charged|pricing|prices?|оплат\p{L}*|платеж\p{L}*|платёж\p{L}*|сч[её]т\p{L}*)(?: |$)/u,
  ],
  [
    "account",
    /(?:^| )(?:accounts?|passwords?|login|log in|sign in|аккаунт\p{L}*|парол\p{L}*|войти|регистрац\p{L}*)(?: |$)/u,
  ],
  [
    "support_hours",
    /(?:^| )(?:support hours|opening hours|business hours|hours of operation|график работы|часы работы|время работы)(?: |$)/u,
  ],
];
export function classifyGapTopic(text: string): KnownGapTopic {
  const words =
    text
      .normalize("NFKC")
      .toLowerCase()
      .match(/\p{L}+/gu)
      ?.join(" ") ?? "";
  return rules.find(([, pattern]) => pattern.test(words))?.[0] ?? "other";
}

export type KnowledgeGaps = {
  window_days: 30;
  topics: { topic: KnownGapTopic; count: number }[];
  truncated: boolean;
};
export class KnowledgeGapsService {
  constructor(private pool: Pool) {}
  async list(actor: Member, siteId: string): Promise<KnowledgeGaps> {
    return memberTx(this.pool, actor, async (tx, current) => {
      requireRole(current, "admin");
      if (
        !(
          await tx.query(
            "SELECT id FROM sites WHERE id=$1 AND state='active'",
            [siteId],
          )
        ).rows.length
      )
        throw new DomainError(404, "NOT_FOUND");
      const rows = (
        await tx.query<{ body: string; truncated: boolean }>(
          `WITH eligible AS MATERIALIZED (
            SELECT e.id,e.conversation_id,e.seq,e.created_at
            FROM conversation_events e
            JOIN conversations c ON c.id=e.conversation_id AND c.workspace_id=e.workspace_id AND c.site_id=e.site_id
            JOIN visitors v ON v.id=c.visitor_id AND v.workspace_id=c.workspace_id AND v.site_id=c.site_id
            WHERE e.site_id=$1 AND e.type='conversation.handoff'
              AND e.payload->>'reason' IN ('NO_SOURCES','PROVIDER_HANDOFF')
              AND e.created_at>=now()-interval '30 days' AND e.created_at<=now()
              AND v.blocked_at IS NULL AND v.deleted_at IS NULL
              AND EXISTS (
                SELECT 1 FROM ai_runs r
                WHERE r.conversation_id=e.conversation_id AND r.workspace_id=e.workspace_id AND r.site_id=e.site_id
                  AND r.execution_kind='autopilot' AND r.trigger_seq<e.seq
                  AND r.finished_at=e.created_at
                  AND ((e.payload->>'reason'='NO_SOURCES' AND r.error_code='NO_SOURCES' AND r.state='suppressed')
                    OR (e.payload->>'reason'='PROVIDER_HANDOFF' AND r.state='succeeded' AND r.handoff=true AND r.error_code IS NULL))
              )
              AND EXISTS (
                SELECT 1 FROM messages m WHERE m.conversation_id=e.conversation_id
                  AND m.workspace_id=e.workspace_id AND m.site_id=e.site_id
                  AND m.sender_kind='visitor' AND m.visibility='public' AND m.public_seq IS NOT NULL AND m.seq<e.seq
              )
            ORDER BY e.created_at DESC,e.id DESC LIMIT 1001
          ), bounded AS (
            SELECT * FROM eligible ORDER BY created_at DESC,id DESC LIMIT 1000
          )
          SELECT m.body,(SELECT count(*)>1000 FROM eligible) AS truncated
          FROM bounded e
          CROSS JOIN LATERAL (
            SELECT body FROM messages m WHERE m.conversation_id=e.conversation_id
              AND m.site_id=$1 AND m.sender_kind='visitor' AND m.visibility='public'
              AND m.public_seq IS NOT NULL AND m.seq<e.seq ORDER BY m.seq DESC LIMIT 1
          ) m`,
          [siteId],
        )
      ).rows;
      const counts = new Map<KnownGapTopic, number>();
      for (const row of rows) {
        const topic = classifyGapTopic(row.body);
        counts.set(topic, (counts.get(topic) ?? 0) + 1);
      }
      return {
        window_days: 30,
        topics: topicOrder
          .filter((topic) => counts.has(topic))
          .map((topic) => ({ topic, count: counts.get(topic)! })),
        truncated: rows[0]?.truncated ?? false,
      };
    });
  }
}
