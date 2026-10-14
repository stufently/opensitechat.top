import { createAdmissionIpResolver } from "../plugins/rate-limit.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Type, type Static } from "@sinclair/typebox";
import type { Pool } from "pg";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import {
  UUID,
  object,
  DomainError,
} from "../../../../packages/contracts/src/common.js";
import { getMember, type AuthInstance } from "../plugins/auth.js";
import {
  VisitorService,
  assertVisitor,
} from "../../../../packages/domain/src/identity/visitor.js";
import { DEFAULT_ENGAGEMENT } from "../../../../packages/domain/src/sites/engagement.js";
import { ConversationsService } from "../../../../packages/domain/src/conversations/service.js";
import {
  InboxService,
  type InboxFilters,
} from "../../../../packages/domain/src/conversations/inbox.js";
import { withTenant } from "../../../../packages/db/src/tenant-transaction.js";
import { Temporal } from "@js-temporal/polyfill";
import {
  DEFAULT_SCHEDULE,
  currentOrNextOpen,
  type BusinessSchedule,
} from "../../../../packages/domain/src/notifications/schedule.js";
const Message = object({
  client_message_id: UUID,
  body: Type.String({ maxLength: 16000 }),
  attachment_ids: Type.Array(UUID, { maxItems: 3, uniqueItems: true }),
  visibility: Type.Optional(
    Type.Union([Type.Literal("public"), Type.Literal("private")]),
  ),
  expected_version: Type.Optional(Type.Integer({ minimum: 1 })),
});
const Create = object({ first_message: Message });
const StaffMessage = object({
  ...Message.properties,
  ai_run_id: Type.Optional(UUID),
  ai_source_changed_ack: Type.Optional(Type.Boolean()),
});
const Status = Type.Union(
  ["open", "pending", "resolved", "spam"].map((x) => Type.Literal(x)),
);
const Params = object({ workspace_id: UUID, id: UUID });
const WidgetParams = object({ id: UUID });
const Cursor = object({
  cursor: Type.Optional(Type.String({ pattern: "^[0-9]{1,19}$" })),
});
const MessagePage = object({
  before_message_id: Type.Optional(UUID),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});
const ReceiptCursor = Type.String({ pattern: "^(0|[1-9][0-9]{0,18})$" });
const VisitorReceipt = object({
  delivered_public_seq: ReceiptCursor,
  read_public_seq: ReceiptCursor,
});
const MemberReceipt = object({
  delivered_seq: ReceiptCursor,
  read_seq: ReceiptCursor,
});
const Typing = object({
  active: Type.Boolean(),
  visibility: Type.Optional(
    Type.Union([Type.Literal("public"), Type.Literal("private")]),
  ),
});
export async function registerConversations(
  app: FastifyInstance,
  c: AppConfig,
  auth: AuthInstance,
  authPool: Pool,
  pool: Pool,
  emailAvailable = false,
) {
  const visitors = new VisitorService(pool, authPool, c),
    chat = new ConversationsService(
      pool,
      { hashingKey: c.hashingKey },
      { hashingKey: c.hashingKey },
    ),
    inbox = new InboxService(pool, c.hashingKey);
  const resolveIp = createAdmissionIpResolver(c.trustedProxyCidrs ?? []);
  const clientIp = (req: FastifyRequest) =>
    resolveIp(
      req.raw.socket.remoteAddress ?? "",
      typeof req.headers["x-forwarded-for"] === "string"
        ? req.headers["x-forwarded-for"]
        : undefined,
    );
  const member = (req: FastifyRequest) =>
    getMember(
      auth,
      authPool,
      req,
      (req.params as { workspace_id: string }).workspace_id,
    );
  const visitor = async (req: FastifyRequest) => {
    if (
      (req.headers.origin &&
        req.headers.origin !== new URL(c.widgetUrl).origin) ||
      (!req.headers.origin && !["GET", "HEAD"].includes(req.method))
    )
      throw new DomainError(403, "INVALID_ORIGIN");
    const value = req.headers.authorization;
    if (!value?.startsWith("Bearer "))
      throw new DomainError(401, "INVALID_SESSION");
    return visitors.authenticate(value.slice(7));
  };
  const key = (req: FastifyRequest) => {
    const value = req.headers["idempotency-key"];
    if (
      typeof value !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        value,
      )
    )
      throw new DomainError(400, "IDEMPOTENCY_KEY_REQUIRED");
    return value;
  };
  app.post<{ Body: { site_key: string; locale?: string } }>(
    "/api/v1/widget/sessions",
    {
      schema: {
        body: object({
          site_key: Type.String({ pattern: "^[a-f0-9]{48}$" }),
          locale: Type.Optional(
            Type.Union([Type.Literal("en"), Type.Literal("ru")]),
          ),
        }),
      },
    },
    async (req, reply) =>
      reply
        .code(201)
        .send(
          await visitors.createSession(
            req.body.site_key,
            String(req.headers.origin ?? ""),
            req.body.locale,
            clientIp(req),
          ),
        ),
  );
  app.get("/api/v1/widget/config", async (req) => {
    const a = await visitor(req);
    const data = await withTenant(pool, a.workspaceId, async (tx) => {
      await assertVisitor(tx, a);
      const site = (
        await tx.query(
          "SELECT public_key,name,default_locale,settings FROM sites WHERE id=$1",
          [a.siteId],
        )
      ).rows[0];
      return {
        schedule: (
          await tx.query(
            "SELECT timezone,weekly,exceptions FROM business_schedules WHERE site_id=$1 ORDER BY version DESC LIMIT 1",
            [a.siteId],
          )
        ).rows[0] as BusinessSchedule | undefined,
        operators_online: (
          await tx.query(
            "SELECT EXISTS(SELECT 1 FROM memberships WHERE state='active' AND available AND last_seen_at>now()-interval'60 seconds')AS online",
          )
        ).rows[0].online as boolean,
        site,
        engagement:
          (
            await tx.query(
              "SELECT settings FROM site_engagement WHERE site_id=$1",
              [a.siteId],
            )
          ).rows[0]?.settings ?? DEFAULT_ENGAGEMENT,
        capabilities: { email_continuation: emailAvailable },
        allowed_origins: (
          await tx.query(
            "SELECT origin FROM site_origins WHERE site_id=$1 AND verified_at IS NOT NULL",
            [a.siteId],
          )
        ).rows.map((x) => x.origin),
        websocket_url: new URL("/api/v1/realtime", c.publicUrl).href.replace(
          /^http/,
          "ws",
        ),
      };
    });
    const { schedule = DEFAULT_SCHEDULE, operators_online, ...config } = data;
    const now = Temporal.Now.instant();
    let next: Temporal.Instant | null = null;
    const date = now
      .toZonedDateTimeISO(schedule.timezone)
      .toPlainDate()
      .toString();
    if (
      schedule.weekly.length ||
      schedule.exceptions.some(
        (row) => row.date >= date && row.intervals.length,
      )
    ) {
      try {
        next = currentOrNextOpen(now, schedule);
      } catch (error) {
        if (!(error instanceof DomainError && error.code === "NO_OPENING"))
          throw error;
      }
    }
    const open = !!next && Temporal.Instant.compare(next, now) === 0;
    return {
      ...config,
      availability: {
        open,
        operators_online,
        next_open_at: open ? null : (next?.toString() ?? null),
      },
    };
  });
  app.get("/api/v1/widget/conversations/active", async (req) => ({
    conversation: await chat.active(await visitor(req)),
  }));
  app.post<{ Params: { id: string }; Body: Record<string, never> }>(
    "/api/v1/widget/conversations/:id/handoff",
    { schema: { params: WidgetParams, body: object({}) } },
    async (req) =>
      chat.handoff(await visitor(req), req.params.id, "VISITOR_REQUEST"),
  );
  app.post<{ Body: Static<typeof Create> }>(
    "/api/v1/widget/conversations",
    { schema: { body: Create } },
    async (req, reply) =>
      reply
        .code(201)
        .send(
          await chat.createConversation(
            await visitor(req),
            req.body,
            key(req),
            { clientIp: clientIp(req), origin: req.headers.origin },
          ),
        ),
  );
  app.post<{ Params: { id: string }; Body: Static<typeof Message> }>(
    "/api/v1/widget/conversations/:id/messages",
    { schema: { params: WidgetParams, body: Message } },
    async (req, reply) =>
      reply.code(201).send(
        await chat.sendMessage(await visitor(req), req.params.id, req.body, {
          origin: req.headers.origin,
        }),
      ),
  );
  app.get<{ Params: { id: string }; Querystring: { cursor?: string } }>(
    "/api/v1/widget/conversations/:id/events",
    { schema: { params: WidgetParams, querystring: Cursor } },
    async (req) =>
      chat.getEvents(
        await visitor(req),
        req.params.id,
        req.query.cursor ?? "0",
      ),
  );
  app.get<{ Params: { id: string }; Querystring: Static<typeof MessagePage> }>(
    "/api/v1/widget/conversations/:id/messages",
    { schema: { params: WidgetParams, querystring: MessagePage } },
    async (req) =>
      chat.getMessages(await visitor(req), req.params.id, req.query),
  );
  app.get<{ Params: { id: string } }>(
    "/api/v1/widget/conversations/:id/receipts",
    { schema: { params: WidgetParams } },
    async (req) => chat.getReceipts(await visitor(req), req.params.id),
  );
  app.post<{ Params: { id: string }; Body: Static<typeof VisitorReceipt> }>(
    "/api/v1/widget/conversations/:id/receipts",
    { schema: { params: WidgetParams, body: VisitorReceipt } },
    async (req, reply) => {
      await chat.updateReceipts(await visitor(req), req.params.id, req.body);
      return reply.code(204).send();
    },
  );
  app.get<{ Params: { id: string } }>(
    "/api/v1/widget/conversations/:id/typing",
    { schema: { params: WidgetParams } },
    async (req) => chat.getTyping(await visitor(req), req.params.id),
  );
  app.post<{ Params: { id: string }; Body: Static<typeof Typing> }>(
    "/api/v1/widget/conversations/:id/typing",
    { schema: { params: WidgetParams, body: Typing } },
    async (req, reply) => {
      await chat.updateTyping(await visitor(req), req.params.id, req.body);
      return reply.code(204).send();
    },
  );
  const prefix = "/api/v1/workspaces/:workspace_id/conversations";
  app.get<{
    Querystring: Omit<InboxFilters, "assignee_id" | "tag_ids"> & {
      assignee_id?: string;
      tag_ids?: string;
    };
  }>(
    prefix,
    {
      schema: {
        params: object({ workspace_id: UUID }),
        querystring: object({
          status: Type.Optional(Status),
          site_id: Type.Optional(UUID),
          assignee_id: Type.Optional(Type.Union([UUID, Type.Literal("none")])),
          tag_ids: Type.Optional(
            Type.String({ maxLength: 1900, pattern: "^[0-9a-fA-F,-]+$" }),
          ),
          search: Type.Optional(Type.String({ maxLength: 254 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          cursor: Type.Optional(Type.String({ maxLength: 2048 })),
        }),
      },
    },
    async (req) => {
      const { tag_ids, assignee_id, ...filters } = req.query;
      return inbox.list(await member(req), {
        ...filters,
        ...(assignee_id === undefined
          ? {}
          : { assignee_id: assignee_id === "none" ? null : assignee_id }),
        ...(tag_ids === undefined ? {} : { tag_ids: tag_ids.split(",") }),
      });
    },
  );
  app.get<{ Params: { workspace_id: string; id: string } }>(
    `${prefix}/:id`,
    { schema: { params: Params } },
    async (req) => inbox.get(await member(req), req.params.id),
  );
  app.get<{
    Params: { workspace_id: string; id: string };
    Querystring: { cursor?: string };
  }>(
    `${prefix}/:id/events`,
    { schema: { params: Params, querystring: Cursor } },
    async (req) =>
      chat.getEvents(await member(req), req.params.id, req.query.cursor ?? "0"),
  );
  app.post<{
    Params: { workspace_id: string; id: string };
    Body: Static<typeof StaffMessage>;
  }>(
    `${prefix}/:id/messages`,
    { schema: { params: Params, body: StaffMessage } },
    async (req, reply) =>
      reply
        .code(201)
        .send(
          await chat.sendMessage(await member(req), req.params.id, req.body),
        ),
  );
  app.get<{
    Params: { workspace_id: string; id: string };
    Querystring: Static<typeof MessagePage>;
  }>(
    `${prefix}/:id/messages`,
    { schema: { params: Params, querystring: MessagePage } },
    async (req) =>
      chat.getMessages(await member(req), req.params.id, req.query),
  );
  app.get<{ Params: { workspace_id: string; id: string } }>(
    `${prefix}/:id/receipts`,
    { schema: { params: Params } },
    async (req) => chat.getReceipts(await member(req), req.params.id),
  );
  app.post<{
    Params: { workspace_id: string; id: string };
    Body: Static<typeof MemberReceipt>;
  }>(
    `${prefix}/:id/receipts`,
    { schema: { params: Params, body: MemberReceipt } },
    async (req, reply) => {
      await chat.updateReceipts(await member(req), req.params.id, req.body);
      return reply.code(204).send();
    },
  );
  app.get<{ Params: { workspace_id: string; id: string } }>(
    `${prefix}/:id/typing`,
    { schema: { params: Params } },
    async (req) => chat.getTyping(await member(req), req.params.id),
  );
  app.post<{
    Params: { workspace_id: string; id: string };
    Body: Static<typeof Typing>;
  }>(
    `${prefix}/:id/typing`,
    { schema: { params: Params, body: Typing } },
    async (req, reply) => {
      await chat.updateTyping(await member(req), req.params.id, req.body);
      return reply.code(204).send();
    },
  );
  app.post<{
    Params: { workspace_id: string; id: string };
    Body: { assignee_id: string | null; expected_version: number };
  }>(
    `${prefix}/:id/assign`,
    {
      schema: {
        params: Params,
        body: object({
          assignee_id: Type.Union([UUID, Type.Null()]),
          expected_version: Type.Integer({ minimum: 1 }),
        }),
      },
    },
    async (req) =>
      chat.assign(
        await member(req),
        req.params.id,
        req.body.assignee_id,
        req.body.expected_version,
      ),
  );
  app.post<{
    Params: { workspace_id: string; id: string };
    Body: {
      status: "open" | "pending" | "resolved" | "spam";
      expected_version: number;
    };
  }>(
    `${prefix}/:id/status`,
    {
      schema: {
        params: Params,
        body: object({
          status: Status,
          expected_version: Type.Integer({ minimum: 1 }),
        }),
      },
    },
    async (req) =>
      chat.status(
        await member(req),
        req.params.id,
        req.body.status,
        req.body.expected_version,
      ),
  );
  return { chat, visitors };
}
