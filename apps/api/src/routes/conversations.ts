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
import { VisitorService } from "../../../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../../../packages/domain/src/conversations/service.js";
import { withTenant } from "../../../../packages/db/src/tenant-transaction.js";
const Message = object({
  client_message_id: UUID,
  body: Type.String({ minLength: 1, maxLength: 16000 }),
  attachment_ids: Type.Array(UUID, { maxItems: 3 }),
  visibility: Type.Optional(
    Type.Union([Type.Literal("public"), Type.Literal("private")]),
  ),
  expected_version: Type.Optional(Type.Integer({ minimum: 1 })),
});
const Create = object({ first_message: Message });
const Status = Type.Union(
  ["open", "pending", "resolved", "spam"].map((x) => Type.Literal(x)),
);
const Params = object({ workspace_id: UUID, id: UUID });
const WidgetParams = object({ id: UUID });
const Cursor = object({
  cursor: Type.Optional(Type.String({ pattern: "^[0-9]{1,19}$" })),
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
    chat = new ConversationsService(pool);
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
          ),
        ),
  );
  app.get("/api/v1/widget/config", async (req) => {
    const a = await visitor(req);
    return withTenant(pool, a.workspaceId, async (tx) => {
      const site = (
        await tx.query(
          "SELECT public_key,name,default_locale,settings FROM sites WHERE id=$1",
          [a.siteId],
        )
      ).rows[0];
      return {
        site,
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
  });
  app.get("/api/v1/widget/conversations/active", async (req) => ({
    conversation: await chat.active(await visitor(req)),
  }));
  app.post<{ Body: Static<typeof Create> }>(
    "/api/v1/widget/conversations",
    { schema: { body: Create } },
    async (req, reply) =>
      reply
        .code(201)
        .send(
          await chat.createConversation(await visitor(req), req.body, key(req)),
        ),
  );
  app.post<{ Params: { id: string }; Body: Static<typeof Message> }>(
    "/api/v1/widget/conversations/:id/messages",
    { schema: { params: WidgetParams, body: Message } },
    async (req, reply) =>
      reply
        .code(201)
        .send(
          await chat.sendMessage(await visitor(req), req.params.id, req.body),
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
  const prefix = "/api/v1/workspaces/:workspace_id/conversations";
  app.get<{ Querystring: { status?: string } }>(
    prefix,
    { schema: { querystring: object({ status: Type.Optional(Status) }) } },
    async (req) => ({
      items: await chat.list(await member(req), req.query.status),
    }),
  );
  app.get<{ Params: { workspace_id: string; id: string } }>(
    `${prefix}/:id`,
    { schema: { params: Params } },
    async (req) => chat.getConversation(await member(req), req.params.id),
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
    Body: Static<typeof Message>;
  }>(
    `${prefix}/:id/messages`,
    { schema: { params: Params, body: Message } },
    async (req, reply) =>
      reply
        .code(201)
        .send(
          await chat.sendMessage(await member(req), req.params.id, req.body),
        ),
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
