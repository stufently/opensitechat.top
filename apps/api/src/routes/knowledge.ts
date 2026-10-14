import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { Type } from "@sinclair/typebox";
import { APIError } from "better-auth";
import { fromNodeHeaders } from "better-auth/node";
import {
  DomainError,
  UUID,
  object,
  requireRole,
} from "../../../../packages/contracts/src/common.js";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import {
  KnowledgeService,
  type SourceInput,
} from "../../../../packages/domain/src/knowledge/service.js";
import { ImportsService } from "../../../../packages/domain/src/knowledge/imports.js";
import { KnowledgeGapsService } from "../../../../packages/domain/src/knowledge/gaps.js";
import { createKnowledgeFetchPort } from "../../../../packages/adapters/src/network/safe-https.js";
import { getMember, type AuthInstance } from "../plugins/auth.js";

type SiteParams = { workspace_id: string; site_id: string };
type SourceParams = SiteParams & { id: string };
export async function registerKnowledge(
  app: FastifyInstance,
  auth: AuthInstance,
  authPool: Pool,
  pool: Pool,
  config: AppConfig,
) {
  const kb = new KnowledgeService(pool),
    imports = new ImportsService(pool, createKnowledgeFetchPort());
  const gaps = new KnowledgeGapsService(pool);
  const base = "/api/v1/workspaces/:workspace_id/sites/:site_id/knowledge";
  const siteParams = object({ workspace_id: UUID, site_id: UUID });
  const sourceParams = object({ ...siteParams.properties, id: UUID });
  const expected = Type.Integer({ minimum: 1 });
  const member = async (req: FastifyRequest) => {
    const actor = await getMember(
      auth,
      authPool,
      req,
      (req.params as SiteParams).workspace_id,
    );
    requireRole(actor, "admin");
    return actor;
  };
  await app.register(async (scope) => {
    scope.addHook("onRequest", async (req, reply) => {
      reply.header("cache-control", "no-store").header("vary", "Cookie");
      if (req.headers.authorization !== undefined)
        throw new DomainError(401, "AUTH_REQUIRED");
    });
    scope.addHook("onSend", async (_req, reply) => {
      reply.header("cache-control", "no-store").header("vary", "Cookie");
    });
    scope.get<{ Params: SiteParams }>(
      `${base}/archived`,
      { schema: { params: siteParams } },
      async (req) => ({
        items: await kb.listArchived(await member(req), req.params.site_id),
      }),
    );
    scope.post<{
      Params: SourceParams;
      Body: { expected_version: number; password: string };
    }>(
      `${base}/:id/purge`,
      {
        schema: {
          params: sourceParams,
          body: object({
            expected_version: expected,
            password: Type.String({ minLength: 1, maxLength: 256 }),
          }),
        },
      },
      async (req) => {
        const actor = await member(req);
        if (req.headers.origin !== new URL(config.publicUrl).origin)
          throw new DomainError(403, "INVALID_ORIGIN");
        try {
          await auth.api.verifyPassword({
            headers: fromNodeHeaders(req.headers),
            body: { password: req.body.password },
          });
        } catch (error) {
          if (error instanceof APIError)
            throw new DomainError(401, "REAUTH_REQUIRED");
          throw error;
        }
        return kb.purgeArchived(
          actor,
          req.params.site_id,
          req.params.id,
          req.body.expected_version,
        );
      },
    );
  });
  app.get<{ Params: SiteParams }>(
    `${base}/gaps`,
    { schema: { params: siteParams } },
    async (req) => gaps.list(await member(req), req.params.site_id),
  );
  app.post<{
    Params: SiteParams;
    Body: SourceInput & { source_id?: string; expected_version?: number };
  }>(
    `${base}/versions`,
    {
      bodyLimit: 450000,
      schema: {
        params: siteParams,
        body: object({
          title: Type.String({ minLength: 1, maxLength: 200 }),
          body: Type.String({ minLength: 1, maxLength: 102400 }),
          kind: Type.Optional(
            Type.Union([Type.Literal("text"), Type.Literal("faq")]),
          ),
          locale: Type.Optional(
            Type.Union([
              Type.Literal("en"),
              Type.Literal("ru"),
              Type.Literal("simple"),
            ]),
          ),
          source_id: Type.Optional(UUID),
          expected_version: Type.Optional(expected),
        }),
      },
    },
    async (req, reply) =>
      reply
        .code(201)
        .send(
          await kb.stage(
            await member(req),
            req.params.site_id,
            req.body,
            req.body.source_id,
            req.body.expected_version,
          ),
        ),
  );
  app.get<{ Params: SourceParams }>(
    `${base}/:id/versions`,
    { schema: { params: sourceParams } },
    async (req) => ({
      items: await kb.versions(
        await member(req),
        req.params.site_id,
        req.params.id,
      ),
    }),
  );
  app.post<{
    Params: SourceParams;
    Body: { version_id: string; expected_version: number };
  }>(
    `${base}/:id/publish`,
    {
      schema: {
        params: sourceParams,
        body: object({ version_id: UUID, expected_version: expected }),
      },
    },
    async (req) =>
      kb.publish(
        await member(req),
        req.params.site_id,
        req.params.id,
        req.body.version_id,
        req.body.expected_version,
      ),
  );
  app.post<{ Params: SourceParams; Body: { expected_version: number } }>(
    `${base}/:id/unpublish`,
    {
      schema: {
        params: sourceParams,
        body: object({ expected_version: expected }),
      },
    },
    async (req) =>
      kb.unpublish(
        await member(req),
        req.params.site_id,
        req.params.id,
        req.body.expected_version,
      ),
  );
  app.delete<{ Params: SourceParams; Body: { expected_version: number } }>(
    `${base}/:id`,
    {
      schema: {
        params: sourceParams,
        body: object({ expected_version: expected }),
      },
    },
    async (req) =>
      kb.remove(
        await member(req),
        req.params.site_id,
        req.params.id,
        req.body.expected_version,
      ),
  );
  app.post<{
    Params: SiteParams;
    Body: {
      url: string;
      title: string;
      source_id?: string;
      expected_version?: number;
      request_key: string;
    };
  }>(
    `${base}/imports`,
    {
      schema: {
        params: siteParams,
        body: object({
          url: Type.String({ minLength: 1, maxLength: 2048 }),
          title: Type.String({ minLength: 1, maxLength: 200 }),
          source_id: Type.Optional(UUID),
          expected_version: Type.Optional(expected),
          request_key: UUID,
        }),
      },
    },
    async (req, reply) =>
      reply.code(202).send(
        await imports.request(await member(req), req.params.site_id, {
          url: req.body.url,
          title: req.body.title,
          sourceId: req.body.source_id,
          expectedVersion: req.body.expected_version,
          request_key: req.body.request_key,
        }),
      ),
  );
  app.get<{ Params: SourceParams }>(
    `${base}/imports/:id`,
    { schema: { params: sourceParams } },
    async (req) =>
      imports.get(await member(req), req.params.site_id, req.params.id),
  );
}
