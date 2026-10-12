import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import { memberTx } from "../workspaces/service.js";
export type ReportFilters = {
  from: string;
  to: string;
  site_id?: string;
  initial_only?: boolean;
};
export type Report = {
  period: { from: string; to: string; timezone: "UTC" };
  as_of: string;
  new_conversations: number;
  cycles: {
    total: number;
    answered: number;
    unanswered: number;
    pending: number;
    closed_without_reply: number;
  };
  first_reply: {
    median_business_seconds: number | null;
    p90_business_seconds: number | null;
    sample_size: number;
    excluded: number;
  };
  sla: { eligible: number; breached: number; breach_rate: number | null };
  csat: {
    good: number;
    bad: number;
    sample_size: number;
    good_rate: number | null;
  };
  ai: { confirmed_resolutions: number; silent_24h: number };
};
export function validateReportFilters(filters: ReportFilters): ReportFilters {
  const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
  const from = Date.parse(filters.from),
    to = Date.parse(filters.to);
  if (
    !utc.test(filters.from) ||
    !utc.test(filters.to) ||
    !Number.isFinite(from) ||
    !Number.isFinite(to) ||
    from >= to ||
    to - from > 90 * 86400000 ||
    (filters.initial_only !== undefined &&
      typeof filters.initial_only !== "boolean") ||
    (filters.site_id !== undefined &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        filters.site_id,
      ))
  )
    throw new DomainError(422, "INVALID_REPORT_RANGE");
  // Reject calendar normalization (e.g. February 30) rather than silently changing the period.
  if (
    new Date(from).toISOString().slice(0, 19) !== filters.from.slice(0, 19) ||
    new Date(to).toISOString().slice(0, 19) !== filters.to.slice(0, 19)
  )
    throw new DomainError(422, "INVALID_REPORT_RANGE");
  return {
    ...filters,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
  };
}
export class MetricsService {
  constructor(private pool: Pool) {}
  async get(actor: Member, input: ReportFilters): Promise<Report> {
    const filters = validateReportFilters(input);
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        requireRole(current, "admin");
        if (
          filters.site_id &&
          !(
            await tx.query(
              "SELECT id FROM sites WHERE id=$1 AND state='active'",
              [filters.site_id],
            )
          ).rows.length
        )
          throw new DomainError(404, "NOT_FOUND");
        const asOf: Date = (
          await tx.query("SELECT transaction_timestamp() AS now")
        ).rows[0].now;
        const params = [
          filters.from,
          filters.to,
          filters.site_id ?? null,
          filters.initial_only ?? false,
          asOf,
        ];
        const cycle = (
          await tx.query(
            `WITH selected AS (
        SELECT x.*,CASE WHEN x.answered_at<=$5 THEN 'answered' WHEN x.closed_at<=$5 THEN 'closed_without_reply' ELSE 'pending' END AS observed_state,
          CASE WHEN x.closed_at<=$5 THEN x.closed_at ELSE NULL END AS observed_closed_at FROM service_cycles x JOIN conversations c ON c.id=x.conversation_id JOIN sites s ON s.id=c.site_id AND s.state='active' JOIN visitors v ON v.id=c.visitor_id AND v.deleted_at IS NULL AND v.blocked_at IS NULL
        WHERE x.opened_at>=$1 AND x.opened_at<$2 AND x.opened_at<=$5 AND ($3::uuid IS NULL OR x.site_id=$3) AND (NOT $4 OR x.cycle_no=1)
      ) SELECT count(*)::int total,count(*)FILTER(WHERE observed_state='answered')::int answered,count(*)FILTER(WHERE observed_state='pending')::int pending,count(*)FILTER(WHERE observed_state='closed_without_reply')::int closed,
        percentile_cont(0.5)WITHIN GROUP(ORDER BY business_seconds)FILTER(WHERE observed_state='answered') median,
        percentile_cont(0.9)WITHIN GROUP(ORDER BY business_seconds)FILTER(WHERE observed_state='answered') p90,
        count(*)FILTER(WHERE due_at<=$5 OR observed_state='answered')::int eligible,
        count(*)FILTER(WHERE (due_at<=$5 OR observed_state='answered') AND (breached_at<=$5 OR due_at<=COALESCE(observed_closed_at,$5)))::int breached FROM selected`,
            params,
          )
        ).rows[0];
        const fresh = `JOIN sites s ON s.id=c.site_id AND s.state='active' JOIN visitors v ON v.id=c.visitor_id AND v.deleted_at IS NULL AND v.blocked_at IS NULL`;
        const created = (
          await tx.query(
            `SELECT count(*)::int n FROM conversations c ${fresh} JOIN LATERAL(SELECT min(created_at) AS at FROM messages WHERE conversation_id=c.id AND sender_kind='visitor' AND visibility='public')m ON true WHERE m.at>=$1 AND m.at<$2 AND m.at<=$4 AND ($3::uuid IS NULL OR c.site_id=$3)`,
            [filters.from, filters.to, filters.site_id ?? null, asOf],
          )
        ).rows[0].n;
        const ratings = (
          await tx.query(
            `SELECT count(*)FILTER(WHERE r.rating='good')::int good,count(*)FILTER(WHERE r.rating='bad')::int bad FROM csat_ratings r JOIN conversations c ON c.id=r.conversation_id ${fresh} WHERE r.created_at>=$1 AND r.created_at<$2 AND r.created_at<=$4 AND ($3::uuid IS NULL OR r.site_id=$3)`,
            [filters.from, filters.to, filters.site_id ?? null, asOf],
          )
        ).rows[0];
        const confirmed = (
          await tx.query(
            `SELECT count(*)::int n FROM ai_confirmed_resolutions r JOIN conversations c ON c.id=r.conversation_id ${fresh} WHERE r.confirmed_at>=$1 AND r.confirmed_at<$2 AND r.confirmed_at<=$4 AND ($3::uuid IS NULL OR r.site_id=$3)`,
            [filters.from, filters.to, filters.site_id ?? null, asOf],
          )
        ).rows[0].n;
        const silent = (
          await tx.query(
            `SELECT count(*)::int n FROM conversations c ${fresh}
        JOIN LATERAL(SELECT seq,created_at FROM messages WHERE conversation_id=c.id AND sender_kind='visitor' AND visibility='public' AND created_at<=$4 ORDER BY seq DESC LIMIT 1)question ON true
        JOIN LATERAL(SELECT m.seq,m.created_at FROM messages m JOIN ai_runs r ON r.id=m.ai_run_id WHERE m.conversation_id=c.id AND m.created_at<=$4 AND m.sender_kind='ai' AND m.visibility='public' AND r.state='succeeded' AND r.execution_kind='autopilot' AND r.handling_version=c.handling_version AND r.trigger_seq=question.seq ORDER BY m.seq DESC LIMIT 1)answer ON true
        WHERE c.status='open' AND c.handling_mode='ai_active' AND c.assignee_id IS NULL AND answer.seq>question.seq AND c.last_ai_answered_trigger_seq=question.seq AND answer.created_at<=$4::timestamptz-interval'24 hours' AND answer.created_at>=$1 AND answer.created_at<$2 AND ($3::uuid IS NULL OR c.site_id=$3)
        AND NOT EXISTS(SELECT 1 FROM messages later WHERE later.conversation_id=c.id AND later.visibility='public' AND later.created_at<=$4 AND later.seq>answer.seq)`,
            [filters.from, filters.to, filters.site_id ?? null, asOf],
          )
        ).rows[0].n;
        const sample = ratings.good + ratings.bad;
        return {
          period: { from: filters.from, to: filters.to, timezone: "UTC" },
          as_of: asOf.toISOString(),
          new_conversations: created,
          cycles: {
            total: cycle.total,
            answered: cycle.answered,
            unanswered: cycle.pending + cycle.closed,
            pending: cycle.pending,
            closed_without_reply: cycle.closed,
          },
          first_reply: {
            median_business_seconds: cycle.median,
            p90_business_seconds: cycle.p90,
            sample_size: cycle.answered,
            excluded: cycle.pending + cycle.closed,
          },
          sla: {
            eligible: cycle.eligible,
            breached: cycle.breached,
            breach_rate: cycle.eligible
              ? cycle.breached / cycle.eligible
              : null,
          },
          csat: {
            good: ratings.good,
            bad: ratings.bad,
            sample_size: sample,
            good_rate: sample ? ratings.good / sample : null,
          },
          ai: { confirmed_resolutions: confirmed, silent_24h: silent },
        };
      },
      false,
      "repeatable read",
    );
  }
}
