import { Type } from "@sinclair/typebox";
import { fromNodeHeaders } from "better-auth/node";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  object,
  UUID,
  DomainError,
} from "../../../../packages/contracts/src/common.js";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import {
  PreferencesService,
  type PreferencesPatch,
} from "../../../../packages/domain/src/notifications/preferences.js";
import {
  ScheduleService,
  type BusinessSchedule,
} from "../../../../packages/domain/src/notifications/schedule.js";
import type { NotificationPort } from "../../../../packages/domain/src/ports/notifications.js";
import { getMember, type AuthInstance } from "../plugins/auth.js";
import { memberTx } from "../../../../packages/domain/src/workspaces/service.js";

export async function registerNotifications(
  app: FastifyInstance,
  config: AppConfig,
  auth: AuthInstance,
  authPool: Pool,
  pool: Pool,
  port: NotificationPort,
) {
  const prefs = new PreferencesService(pool, {
      masterKey: config.masterKey,
      capabilities: port.capabilities,
      allowsPushEndpoint: port.allowsPushEndpoint,
    }),
    schedules = new ScheduleService(pool);
  const prefix = "/api/v1/workspaces/:workspace_id",
    params = object({ workspace_id: UUID });
  const member = (req: FastifyRequest) =>
    getMember(auth, authPool, req, (req.params as any).workspace_id);
  const session = async (req: FastifyRequest) => {
    const s = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });
    if (!s) throw new DomainError(401, "AUTH_REQUIRED");
    return s.session.id;
  };
  const publicPrefs = (value: unknown) => ({
    ...(value as object),
    vapid_public_key: config.pushVapid?.publicKey ?? null,
  });
  const time = Type.String({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" });
  const interval = object({
    start: time,
    end: Type.String({ pattern: "^(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)$" }),
  });
  app.get(`${prefix}/notifications`, { schema: { params } }, async (req) =>
    publicPrefs(await prefs.get(await member(req))),
  );
  app.patch<{ Body: PreferencesPatch }>(
    `${prefix}/notifications`,
    {
      schema: {
        params,
        body: object({
          expected_version: Type.Integer({ minimum: 1 }),
          channels: Type.Optional(
            object({
              email: Type.Boolean(),
              push: Type.Boolean(),
              telegram: Type.Optional(Type.Boolean()),
            }),
          ),
          event_types: Type.Optional(
            Type.Array(
              Type.Union([
                Type.Literal("message.created"),
                Type.Literal("conversation.handoff"),
                Type.Literal("conversation.assigned"),
                Type.Literal("sla.breached"),
                Type.Literal("sla.escalated"),
              ]),
              { maxItems: 5, uniqueItems: true },
            ),
          ),
          quiet_hours: Type.Optional(
            Type.Union([
              Type.Null(),
              object({
                timezone: Type.String({ minLength: 1, maxLength: 100 }),
                start: time,
                end: time,
              }),
            ]),
          ),
        }),
      },
    },
    async (req) => publicPrefs(await prefs.update(await member(req), req.body)),
  );
  app.post<{ Body: { available?: boolean; capacity?: number } }>(
    `${prefix}/presence`,
    {
      schema: {
        params,
        body: object({
          available: Type.Optional(Type.Boolean()),
          capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
        }),
      },
    },
    async (req) => {
      const actor = await member(req);
      if (req.body.capacity !== undefined)
        await memberTx(pool, actor, async (tx, current) => {
          await tx.query("UPDATE memberships SET capacity=$2 WHERE id=$1", [
            current.membershipId,
            req.body.capacity,
          ]);
        });
      return prefs.presence(
        actor,
        req.body.available === undefined
          ? {}
          : { available: req.body.available },
      );
    },
  );
  app.get(
    `${prefix}/notifications/subscriptions`,
    { schema: { params } },
    async (req) => ({
      items: await prefs.subscriptions(await member(req), await session(req)),
    }),
  );
  app.post<{
    Body: { endpoint: string; keys: { p256dh: string; auth: string } };
  }>(
    `${prefix}/notifications/subscriptions`,
    {
      schema: {
        params,
        body: object({
          endpoint: Type.String({ minLength: 1, maxLength: 2048 }),
          keys: object({
            p256dh: Type.String({ minLength: 80, maxLength: 100 }),
            auth: Type.String({ minLength: 20, maxLength: 30 }),
          }),
        }),
      },
    },
    async (req, reply) =>
      reply
        .code(201)
        .send(
          await prefs.subscribe(
            await member(req),
            await session(req),
            req.body,
          ),
        ),
  );
  app.delete<{ Params: { id: string } }>(
    `${prefix}/notifications/subscriptions/:id`,
    { schema: { params: object({ workspace_id: UUID, id: UUID }) } },
    async (req) => prefs.revokeSubscription(await member(req), req.params.id),
  );
  app.delete(
    `${prefix}/notifications/subscriptions`,
    { schema: { params } },
    async (req) => prefs.revokeSession(await member(req), await session(req)),
  );
  app.get<{ Querystring: { limit?: number; before_id?: string } }>(
    `${prefix}/notifications/deliveries`,
    {
      schema: {
        params,
        querystring: object({
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          before_id: Type.Optional(UUID),
        }),
      },
    },
    async (req) => prefs.deliveryLog(await member(req), req.query),
  );
  app.post<{ Params: { id: string } }>(
    `${prefix}/notifications/deliveries/:id/retry`,
    {
      schema: {
        params: object({ workspace_id: UUID, id: UUID }),
        body: object({}),
      },
    },
    async (req) => prefs.retry(await member(req), req.params.id),
  );
  const siteParams = object({ workspace_id: UUID, id: UUID });
  app.get<{ Params: { id: string } }>(
    `${prefix}/sites/:id/schedule`,
    { schema: { params: siteParams } },
    async (req) => schedules.get(await member(req), req.params.id),
  );
  app.put<{
    Params: { id: string };
    Body: BusinessSchedule & { expected_version: number };
  }>(
    `${prefix}/sites/:id/schedule`,
    {
      schema: {
        params: siteParams,
        body: object({
          expected_version: Type.Integer({ minimum: 1 }),
          timezone: Type.String({ minLength: 1, maxLength: 100 }),
          weekly: Type.Array(
            object({
              day: Type.Integer({ minimum: 1, maximum: 7 }),
              ...interval.properties,
            }),
            { maxItems: 56 },
          ),
          exceptions: Type.Array(
            object({
              date: Type.String({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" }),
              intervals: Type.Array(interval, { maxItems: 8 }),
            }),
            { maxItems: 366 },
          ),
        }),
      },
    },
    async (req) => schedules.save(await member(req), req.params.id, req.body),
  );
  return prefs;
}
