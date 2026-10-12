import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { Type } from "@sinclair/typebox";
import {
  UUID,
  object,
  DomainError,
} from "../../../../packages/contracts/src/common.js";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import { getMember, type AuthInstance } from "../plugins/auth.js";
import {
  MetricsService,
  type Report,
} from "../../../../packages/domain/src/reporting/metrics.js";
import { CSATService } from "../../../../packages/domain/src/reporting/csat.js";
import { WidgetHistoryService } from "../../../../packages/domain/src/conversations/widget-history.js";
import { VisitorService } from "../../../../packages/domain/src/identity/visitor.js";
import {
  EngagementService,
  type Engagement,
} from "../../../../packages/domain/src/sites/engagement.js";
const Filters = object({
  from: Type.String({ format: "date-time" }),
  to: Type.String({ format: "date-time" }),
  site_id: Type.Optional(UUID),
  initial_only: Type.Optional(Type.Boolean()),
});
const Starter = object({
  label: Type.String({ minLength: 1, maxLength: 60 }),
  text: Type.String({ minLength: 1, maxLength: 8000 }),
});
const EngagementSettings = object({
  starters: Type.Array(Starter, { maxItems: 3 }),
  invitation: Type.Union([
    Type.Null(),
    object({
      enabled: Type.Boolean(),
      path_prefix: Type.String({ minLength: 1, maxLength: 2048 }),
      delay_seconds: Type.Integer({ minimum: 15, maximum: 120 }),
      text: Type.String({ minLength: 1, maxLength: 240 }),
    }),
  ]),
});
export function reportCSV(report: Report) {
  const rows: (string | number | null)[][] = [
    ["metric", "value"],
    ["period_from", report.period.from],
    ["period_to", report.period.to],
    ["timezone", "UTC"],
    ["as_of", report.as_of],
    ["new_conversations", report.new_conversations],
  ];
  for (const group of ["cycles", "first_reply", "sla", "csat", "ai"] as const)
    for (const [key, value] of Object.entries(report[group]))
      rows.push([`${group}.${key}`, value]);
  return (
    rows
      .map((row) =>
        row
          .map((value) => `"${String(value ?? "").replaceAll('"', '""')}"`)
          .join(","),
      )
      .join("\r\n") + "\r\n"
  );
}
export async function registerReporting(
  app: FastifyInstance,
  config: AppConfig,
  auth: AuthInstance,
  authPool: Pool,
  pool: Pool,
) {
  const metrics = new MetricsService(pool),
    csat = new CSATService(pool),
    engagement = new EngagementService(pool),
    visitors = new VisitorService(pool, authPool, config),
    prefix = "/api/v1/workspaces/:workspace_id";
  const member = (req: FastifyRequest) =>
    getMember(
      auth,
      authPool,
      req,
      (req.params as { workspace_id: string }).workspace_id,
    );
  const visitor = (req: FastifyRequest) => {
    if (
      (req.headers.origin &&
        req.headers.origin !== new URL(config.widgetUrl).origin) ||
      (!req.headers.origin && req.method !== "GET")
    )
      throw new DomainError(403, "INVALID_ORIGIN");
    if (!req.headers.authorization?.startsWith("Bearer "))
      throw new DomainError(401, "INVALID_SESSION");
    return visitors.authenticate(req.headers.authorization.slice(7));
  };
  for (const csv of [false, true])
    app.get<{
      Querystring: {
        from: string;
        to: string;
        site_id?: string;
        initial_only?: boolean;
      };
    }>(
      `${prefix}/reports${csv ? ".csv" : ""}`,
      {
        schema: {
          params: object({ workspace_id: UUID }),
          querystring: Filters,
        },
      },
      async (req, reply) => {
        const report = await metrics.get(await member(req), req.query);
        reply.header("Cache-Control", "private, no-store");
        if (csv)
          return reply
            .type("text/csv; charset=utf-8")
            .header(
              "Content-Disposition",
              'attachment; filename="opensitechat-report.csv"',
            )
            .send(reportCSV(report));
        return report;
      },
    );
  app.get<{ Params: { workspace_id: string; id: string } }>(
    `${prefix}/sites/:id/engagement`,
    { schema: { params: object({ workspace_id: UUID, id: UUID }) } },
    async (req) => engagement.get(await member(req), req.params.id),
  );
  app.put<{
    Params: { workspace_id: string; id: string };
    Body: { expected_version: number; settings: Engagement };
  }>(
    `${prefix}/sites/:id/engagement`,
    {
      schema: {
        params: object({ workspace_id: UUID, id: UUID }),
        body: object({
          expected_version: Type.Integer({ minimum: 0 }),
          settings: EngagementSettings,
        }),
      },
    },
    async (req) => engagement.save(await member(req), req.params.id, req.body),
  );
  const widget = "/api/v1/widget/conversations/:id",
    params = object({ id: UUID });
  const history = new WidgetHistoryService(pool);
  app.get("/api/v1/widget/conversations/recent", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store");
    return { conversation: await history.recent(await visitor(req)) };
  });
  app.get<{ Params: { id: string } }>(
    `${widget}/csat`,
    { schema: { params } },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      return csat.get(await visitor(req), req.params.id);
    },
  );
  app.post<{
    Params: { id: string };
    Body: { resolution_no: number; rating: "good" | "bad" };
  }>(
    `${widget}/csat`,
    {
      schema: {
        params,
        body: object({
          resolution_no: Type.Integer({ minimum: 1 }),
          rating: Type.Union([Type.Literal("good"), Type.Literal("bad")]),
        }),
      },
    },
    async (req) => csat.submit(await visitor(req), req.params.id, req.body),
  );
  app.post<{ Params: { id: string }; Body: { expected_version: number } }>(
    `${widget}/ai/confirmed`,
    {
      schema: {
        params,
        body: object({ expected_version: Type.Integer({ minimum: 1 }) }),
      },
    },
    async (req) =>
      csat.confirmAIResolution(
        await visitor(req),
        req.params.id,
        req.body.expected_version,
      ),
  );
}
