import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { Type, type Static } from "@sinclair/typebox";
import { getMember, type AuthInstance } from "../plugins/auth.js";
import {
  WorkspacesService,
  memberTx,
  audit,
} from "../../../../packages/domain/src/workspaces/service.js";
import {
  DomainError,
  requireRole,
} from "../../../../packages/contracts/src/common.js";
const Settings = Type.Object(
  {
    color: Type.Optional(Type.String({ pattern: "^#[0-9a-fA-F]{6}$" })),
    title: Type.Optional(Type.String({ maxLength: 80 })),
    greeting: Type.Optional(Type.String({ maxLength: 500 })),
    offline_text: Type.Optional(Type.String({ maxLength: 500 })),
    position: Type.Optional(
      Type.Union([Type.Literal("left"), Type.Literal("right")]),
    ),
    fallback_contact: Type.Optional(Type.String({ maxLength: 300 })),
    collect_page_url: Type.Optional(Type.Boolean()),
    schedule: Type.Optional(
      Type.Object(
        {
          timezone: Type.String({ maxLength: 80 }),
          intervals: Type.Array(
            Type.Object(
              {
                day: Type.Integer({ minimum: 0, maximum: 6 }),
                start: Type.String({ pattern: "^[0-2][0-9]:[0-5][0-9]$" }),
                end: Type.String({ pattern: "^[0-2][0-9]:[0-5][0-9]$" }),
              },
              { additionalProperties: false },
            ),
            { maxItems: 21 },
          ),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
const SiteInput = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 120 }),
    origin: Type.Optional(Type.String({ maxLength: 500 })),
    default_locale: Type.Optional(
      Type.Union([Type.Literal("en"), Type.Literal("ru")]),
    ),
  },
  { additionalProperties: false },
);
export async function registerAdministration(
  app: FastifyInstance,
  auth: AuthInstance,
  authPool: Pool,
  pool: Pool,
) {
  const service = new WorkspacesService(pool),
    prefix = "/api/v1/workspaces/:workspace_id";
  const actor = (req: FastifyRequest) =>
    getMember(
      auth,
      authPool,
      req,
      (req.params as { workspace_id: string }).workspace_id,
    );
  app.get(`${prefix}/sites`, async (req) =>
    memberTx(pool, await actor(req), async (tx) => ({
      items: (
        await tx.query(
          "SELECT s.*,(SELECT json_agg(o.origin)FROM site_origins o WHERE o.workspace_id=s.workspace_id AND o.site_id=s.id)AS origins FROM sites s ORDER BY s.created_at,s.id",
        )
      ).rows,
    })),
  );
  app.post<{ Body: Static<typeof SiteInput> }>(
    `${prefix}/sites`,
    { schema: { body: SiteInput } },
    async (req, reply) =>
      reply
        .code(201)
        .send(await service.createSite(await actor(req), req.body)),
  );
  app.patch<{
    Params: { workspace_id: string; id: string };
    Body: {
      name?: string;
      settings?: Static<typeof Settings>;
      expected_version: number;
    };
  }>(
    `${prefix}/sites/:id`,
    {
      schema: {
        body: Type.Object(
          {
            name: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
            settings: Type.Optional(Settings),
            expected_version: Type.Integer({ minimum: 1 }),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (req) =>
      memberTx(pool, await actor(req), async (tx, a) => {
        requireRole(a, "admin");
        const settings = req.body.settings;
        if (settings?.schedule) {
          try {
            new Intl.DateTimeFormat("en", {
              timeZone: settings.schedule.timezone,
            });
          } catch {
            throw new DomainError(422, "INVALID_TIMEZONE");
          }
          for (const x of settings.schedule.intervals)
            if (x.start >= x.end || x.start > "23:59" || x.end > "23:59")
              throw new DomainError(422, "INVALID_SCHEDULE");
        }
        const row = (
          await tx.query(
            "UPDATE sites SET name=COALESCE($2,name),settings=COALESCE($3,settings),version=version+1,updated_at=now()WHERE id=$1 AND version=$4 RETURNING *",
            [
              req.params.id,
              req.body.name ?? null,
              settings ? JSON.stringify(settings) : null,
              req.body.expected_version,
            ],
          )
        ).rows[0];
        if (!row) {
          if (
            !(
              await tx.query("SELECT id FROM sites WHERE id=$1", [
                req.params.id,
              ])
            ).rows.length
          )
            throw new DomainError(404, "NOT_FOUND");
          throw new DomainError(409, "VERSION_CONFLICT");
        }
        await audit(tx, a, "site.updated", row.id);
        return row;
      }),
  );
  app.get(`${prefix}/memberships`, async (req) =>
    memberTx(pool, await actor(req), async (tx, a) => {
      requireRole(a, "admin");
      return {
        items: (
          await tx.query(
            "SELECT id,user_id,role,state,available,capacity,last_seen_at FROM memberships ORDER BY created_at",
          )
        ).rows,
      };
    }),
  );
  app.patch<{
    Params: { workspace_id: string; id: string };
    Body: {
      role?: "owner" | "admin" | "agent";
      state?: "active" | "suspended";
    };
  }>(
    `${prefix}/memberships/:id`,
    {
      schema: {
        body: Type.Object(
          {
            role: Type.Optional(
              Type.Union([
                Type.Literal("owner"),
                Type.Literal("admin"),
                Type.Literal("agent"),
              ]),
            ),
            state: Type.Optional(
              Type.Union([Type.Literal("active"), Type.Literal("suspended")]),
            ),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (req) =>
      service.changeMembership(await actor(req), req.params.id, req.body),
  );
  app.delete<{ Params: { workspace_id: string; id: string } }>(
    `${prefix}/memberships/:id`,
    async (req, reply) => {
      await service.removeMembership(await actor(req), req.params.id);
      return reply.code(204).send();
    },
  );
  app.post<{ Body: { available: boolean; capacity?: number } }>(
    `${prefix}/presence`,
    {
      schema: {
        body: Type.Object(
          {
            available: Type.Boolean(),
            capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (req) =>
      memberTx(pool, await actor(req), async (tx, a) => {
        await tx.query(
          "UPDATE memberships SET available=$2,capacity=COALESCE($3,capacity),last_seen_at=now()WHERE id=$1",
          [a.membershipId, req.body.available, req.body.capacity ?? null],
        );
        return { ok: true };
      }),
  );
  app.get(`${prefix}/audit`, async (req) =>
    memberTx(pool, await actor(req), async (tx, a) => {
      requireRole(a, "admin");
      return {
        items: (
          await tx.query(
            "SELECT id,actor_ref,action,resource_id,safe_metadata,created_at FROM audit_events ORDER BY created_at DESC LIMIT 100",
          )
        ).rows,
      };
    }),
  );
}
