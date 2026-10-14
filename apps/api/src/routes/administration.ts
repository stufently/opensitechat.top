import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { Type, type Static } from "@sinclair/typebox";
import { fromNodeHeaders } from "better-auth/node";
import { getMember, type AuthInstance } from "../plugins/auth.js";
import {
  WorkspacesService,
  memberTx,
  audit,
} from "../../../../packages/domain/src/workspaces/service.js";
import { readQuotaUsage } from "../../../../packages/domain/src/quotas/usage.js";
import {
  DomainError,
  requireRole,
} from "../../../../packages/contracts/src/common.js";
import { withTenant } from "../../../../packages/db/src/tenant-transaction.js";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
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
const InviteInput = Type.Object(
  {
    email: Type.String({ format: "email", maxLength: 320 }),
    role: Type.Union([Type.Literal("admin"), Type.Literal("agent")]),
  },
  { additionalProperties: false },
);
const RegisterInput = Type.Object(
  {
    token: Type.String({ minLength: 1, maxLength: 256 }),
    email: Type.String({ format: "email", maxLength: 320 }),
    password: Type.String({ minLength: 12, maxLength: 128 }),
    name: Type.String({ minLength: 1, maxLength: 120 }),
  },
  { additionalProperties: false },
);
const AcceptInput = Type.Object(
  { token: Type.String({ minLength: 1, maxLength: 256 }) },
  { additionalProperties: false },
);
const TOKEN_WORKSPACE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\./i;

function privateReply(reply: FastifyReply) {
  return reply.header("cache-control", "no-store");
}

function requirePublicOrigin(req: FastifyRequest, config: AppConfig) {
  if (req.headers.origin !== new URL(config.publicUrl).origin) {
    throw new DomainError(403, "INVALID_ORIGIN");
  }
}

export async function registerAdministration(
  app: FastifyInstance,
  auth: AuthInstance,
  authPool: Pool,
  pool: Pool,
  config: AppConfig,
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
  app.get(`${prefix}/invitations`, async (req, reply) =>
    privateReply(reply).send(
      await memberTx(
        pool,
        await actor(req),
        async (tx, a) => {
          requireRole(a, "admin");
          return {
            items: (
              await tx.query(
                "SELECT id,email,role,expires_at,accepted_at FROM invitations ORDER BY created_at,id",
              )
            ).rows,
          };
        },
        true,
      ),
    ),
  );
  app.post<{ Body: Static<typeof InviteInput> }>(
    `${prefix}/invitations`,
    { schema: { body: InviteInput } },
    async (req, reply) =>
      privateReply(reply)
        .code(201)
        .send(await service.invite(await actor(req), req.body)),
  );
  app.post<{ Params: { workspace_id: string; id: string } }>(
    `${prefix}/invitations/:id/reissue`,
    async (req, reply) =>
      privateReply(reply).send(
        await service.reissueInvite(await actor(req), req.params.id),
      ),
  );
  app.get(`${prefix}/usage`, async (req, reply) =>
    privateReply(reply).send(await readQuotaUsage(pool, await actor(req))),
  );
  app.post<{ Body: Static<typeof RegisterInput> }>(
    "/api/v1/account/invitations/register",
    { schema: { body: RegisterInput } },
    async (req, reply) => {
      requirePublicOrigin(req, config);
      const workspace = TOKEN_WORKSPACE.exec(req.body.token)?.[1];
      if (!workspace) throw new DomainError(400, "INVITATION_INVALID");
      const email = req.body.email.trim().toLowerCase();
      const hash = createHash("sha256").update(req.body.token).digest("hex");
      await withTenant(pool, workspace, async (tx) => {
        const life = (
          await tx.query<{ lifecycle: string }>(
            "SELECT lifecycle FROM workspaces WHERE id=$1 FOR UPDATE",
            [workspace],
          )
        ).rows[0];
        if (life?.lifecycle !== "active") {
          throw new DomainError(409, "INVITATION_INVALID");
        }
        const row = (
          await tx.query(
            `SELECT i.id
               FROM invitations i
               JOIN memberships m
                 ON m.id=i.invited_by AND m.workspace_id=i.workspace_id
              WHERE i.token_hash=$1 AND lower(i.email)=lower($2)
              FOR UPDATE OF i`,
            [hash, email],
          )
        ).rows[0];
        const fresh = (
          await tx.query(
            `SELECT i.id
               FROM invitations i
               JOIN memberships m
                 ON m.id=i.invited_by AND m.workspace_id=i.workspace_id
              WHERE i.id=$1 AND i.accepted_at IS NULL AND i.expires_at>now()
                AND m.state='active' AND m.role IN ('admin','owner')`,
            [row?.id ?? null],
          )
        ).rows[0];
        if (!fresh) throw new DomainError(409, "INVITATION_INVALID");
        const existing = await authPool.query(
          'SELECT id FROM "user" WHERE lower(email)=lower($1)',
          [email],
        );
        if (existing.rowCount) throw new DomainError(409, "ACCOUNT_EXISTS");
        await auth.api.signUpEmail({
          body: { email, password: req.body.password, name: req.body.name },
        });
      });
      return privateReply(reply).code(201).send({ created: true });
    },
  );
  app.post<{ Body: Static<typeof AcceptInput> }>(
    "/api/v1/account/invitations/accept",
    { schema: { body: AcceptInput } },
    async (req, reply) => {
      requirePublicOrigin(req, config);
      if (req.headers.authorization !== undefined) {
        throw new DomainError(401, "AUTH_REQUIRED");
      }
      const session = await auth.api.getSession({
        headers: fromNodeHeaders(req.headers),
        query: { disableCookieCache: true, disableRefresh: true },
      });
      if (!session?.user.email) throw new DomainError(401, "AUTH_REQUIRED");
      const accepted = await service.acceptInvite(
        session.user.id,
        session.user.email,
        req.body.token,
      );
      return privateReply(reply).send(accepted);
    },
  );
}
