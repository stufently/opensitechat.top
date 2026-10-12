import { timingSafeEqual } from "node:crypto";
import { fromNodeHeaders } from "better-auth/node";
import { APIError } from "better-auth";
import { Type } from "@sinclair/typebox";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  object,
  UUID,
  DomainError,
} from "../../../../packages/contracts/src/common.js";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import { OwnershipService } from "../../../../packages/domain/src/workspaces/ownership.js";
import { TelegramService } from "../../../../packages/domain/src/integrations/telegram.js";
import { getMember, type AuthInstance } from "../plugins/auth.js";
import {
  accountSecurity,
  withFactorOperation,
} from "../plugins/account-security.js";

export async function registerGovernance(
  app: FastifyInstance,
  config: AppConfig,
  auth: AuthInstance,
  authPool: Pool,
  pool: Pool,
) {
  const ownership = new OwnershipService(pool, config),
    telegram = new TelegramService(pool, authPool, config);
  const prefix = "/api/v1/workspaces/:workspace_id",
    params = object({ workspace_id: UUID }),
    identified = object({ workspace_id: UUID, id: UUID });
  const password = Type.String({ minLength: 1, maxLength: 256 }),
    token = Type.String({ pattern: "^osc_owner_[A-Za-z0-9_-]{43}$" });
  const member = (req: FastifyRequest) =>
    getMember(
      auth,
      authPool,
      req,
      (req.params as { workspace_id: string }).workspace_id,
    );
  async function reauthenticate(req: FastifyRequest, value: string) {
    try {
      await auth.api.verifyPassword({
        headers: fromNodeHeaders(req.headers),
        body: { password: value },
      });
    } catch (error) {
      if (error instanceof APIError)
        throw new DomainError(401, "REAUTH_REQUIRED");
      throw error;
    }
  }
  app.addHook("onSend", async (req, reply) => {
    const route = req.routeOptions.url ?? "";
    if (
      route.startsWith(`${prefix}/ownership/`) ||
      route.startsWith(`${prefix}/telegram`)
    )
      reply.header("cache-control", "no-store");
  });
  app.get(
    `${prefix}/ownership/transfers`,
    { schema: { params } },
    async (req) => ({ items: await ownership.list(await member(req)) }),
  );
  app.post<{ Body: { target_membership_id: string; password: string } }>(
    `${prefix}/ownership/transfers`,
    {
      schema: {
        params,
        body: object({ target_membership_id: UUID, password }),
      },
    },
    async (req, reply) => {
      const actor = await member(req);
      await reauthenticate(req, req.body.password);
      return reply.code(201).send(
        await ownership.request(actor, {
          target_membership_id: req.body.target_membership_id,
        }),
      );
    },
  );
  app.delete<{ Params: { workspace_id: string; id: string } }>(
    `${prefix}/ownership/transfers/:id`,
    { schema: { params: identified } },
    async (req) => ownership.revoke(await member(req), req.params.id),
  );
  app.post<{ Body: { token: string; password: string } }>(
    `${prefix}/ownership/accept`,
    { schema: { params, body: object({ token, password }) } },
    async (req) => {
      const actor = await member(req);
      return withFactorOperation(
        authPool,
        app.factorLocks,
        actor.userId,
        false,
        async () => {
          await reauthenticate(req, req.body.password);
          const session = await auth.api.getSession({
            headers: fromNodeHeaders(req.headers),
            query: { disableCookieCache: true, disableRefresh: true },
          });
          if (!session || session.user.id !== actor.userId)
            throw new DomainError(401, "AUTH_REQUIRED");
          const workspace = (
            await authPool.query(
              "SELECT mode FROM auth_workspace_memberships WHERE workspace_id=$1 AND id=$2 AND user_id=$3 AND state='active' AND lifecycle='active'",
              [actor.workspaceId, actor.membershipId, actor.userId],
            )
          ).rows[0];
          if (!workspace) throw new DomainError(403, "FORBIDDEN");
          if (
            workspace.mode === "saas" &&
            !(await accountSecurity(authPool, session.session.id, actor.userId))
              .session_verified
          )
            throw new DomainError(403, "TOTP_REQUIRED");
          return ownership.accept(actor, { token: req.body.token });
        },
      );
    },
  );
  app.get(`${prefix}/telegram`, { schema: { params } }, async (req) => {
    const actor = await member(req);
    return { available: !!config.telegram, items: await telegram.list(actor) };
  });
  app.post<{ Body: { kind: "private" | "group" } }>(
    `${prefix}/telegram/codes`,
    {
      schema: {
        params,
        body: object({
          kind: Type.Union([Type.Literal("private"), Type.Literal("group")]),
        }),
      },
    },
    async (req, reply) => {
      const actor = await member(req);
      if (!config.telegram) throw new DomainError(503, "TELEGRAM_UNAVAILABLE");
      const issued = await telegram.issueCode(actor, req.body);
      const parameter = req.body.kind === "group" ? "startgroup" : "start";
      return reply.code(201).send({
        ...issued,
        link: `https://t.me/${config.telegram.botUsername}?${parameter}=${issued.code}`,
      });
    },
  );
  app.delete<{ Params: { workspace_id: string; id: string } }>(
    `${prefix}/telegram/:id`,
    { schema: { params: identified } },
    async (req) => telegram.revoke(await member(req), req.params.id),
  );
  app.post<{
    Body: {
      update_id: number;
      message?: { text?: string; chat: { id: number; type: string } };
    };
  }>(
    "/api/v1/integrations/telegram/callback",
    {
      bodyLimit: 16384,
      schema: {
        body: Type.Object({
          update_id: Type.Integer({ minimum: 0 }),
          message: Type.Optional(
            Type.Object({
              text: Type.Optional(Type.String({ maxLength: 4096 })),
              chat: Type.Object({
                id: Type.Integer(),
                type: Type.String({ maxLength: 32 }),
              }),
            }),
          ),
        }),
      },
    },
    async (req) => {
      if (!config.telegram) throw new DomainError(404, "NOT_FOUND");
      const supplied = req.headers["x-telegram-bot-api-secret-token"];
      if (
        typeof supplied !== "string" ||
        Buffer.byteLength(supplied) !==
          Buffer.byteLength(config.telegram.webhookSecret) ||
        !timingSafeEqual(
          Buffer.from(supplied),
          Buffer.from(config.telegram.webhookSecret),
        )
      )
        throw new DomainError(403, "INVALID_PROVIDER_SECRET");
      const message = req.body.message;
      if (!message?.text) return { ok: true };
      const command = message.text.match(
        /^\/start(?:@([A-Za-z0-9_]{5,32}))?\s+(osc_tg_[A-Za-z0-9_-]{43})\s*$/,
      );
      if (
        !command ||
        (command[1] &&
          command[1].toLowerCase() !==
            config.telegram.botUsername.toLowerCase())
      )
        return { ok: true };
      if (
        !Number.isSafeInteger(message.chat.id) ||
        !["private", "group", "supergroup"].includes(message.chat.type)
      )
        throw new DomainError(422, "INVALID_TELEGRAM_CHAT");
      await telegram.connect(command[2]!, {
        id: String(message.chat.id),
        type: message.chat.type as "private" | "group" | "supergroup",
      });
      return { ok: true };
    },
  );
}
