import type { FastifyInstance, FastifyRequest } from "fastify";
import { Type } from "@sinclair/typebox";
import type { Pool } from "pg";
import { UUID, object } from "../../../../packages/contracts/src/common.js";
import { getMember, type AuthInstance } from "../plugins/auth.js";
import { KnowledgeService } from "../../../../packages/domain/src/knowledge/service.js";
import type { AIService } from "../../../../packages/domain/src/ai/service.js";
export async function registerAI(
  app: FastifyInstance,
  auth: AuthInstance,
  authPool: Pool,
  pool: Pool,
  ai: AIService,
) {
  const kb = new KnowledgeService(pool),
    prefix = "/api/v1/workspaces/:workspace_id";
  const member = (req: FastifyRequest) =>
    getMember(
      auth,
      authPool,
      req,
      (req.params as { workspace_id: string }).workspace_id,
    );
  const siteParams = object({ workspace_id: UUID, site_id: UUID });
  const source = object({
    title: Type.String({ minLength: 1, maxLength: 200 }),
    body: Type.String({ minLength: 1, maxLength: 100000 }),
    published: Type.Boolean(),
  });
  app.get<{ Params: { workspace_id: string; site_id: string } }>(
    `${prefix}/sites/:site_id/knowledge`,
    { schema: { params: siteParams } },
    async (req) => ({
      items: await kb.list(await member(req), req.params.site_id),
    }),
  );
  app.get<{ Params: { workspace_id: string; site_id: string; id: string } }>(
    `${prefix}/sites/:site_id/knowledge/:id`,
    {
      schema: {
        params: object({ workspace_id: UUID, site_id: UUID, id: UUID }),
      },
    },
    async (req) => kb.get(await member(req), req.params.site_id, req.params.id),
  );
  app.post<{
    Params: { workspace_id: string; site_id: string };
    Body: { title: string; body: string; published: boolean };
  }>(
    `${prefix}/sites/:site_id/knowledge`,
    { bodyLimit: 450000, schema: { params: siteParams, body: source } },
    async (req, reply) =>
      reply
        .code(201)
        .send(await kb.save(await member(req), req.params.site_id, req.body)),
  );
  app.patch<{
    Params: { workspace_id: string; site_id: string; id: string };
    Body: {
      title: string;
      body: string;
      published: boolean;
      expected_version: number;
    };
  }>(
    `${prefix}/sites/:site_id/knowledge/:id`,
    {
      bodyLimit: 450000,
      schema: {
        params: object({ workspace_id: UUID, site_id: UUID, id: UUID }),
        body: object({
          ...source.properties,
          expected_version: Type.Integer({ minimum: 1 }),
        }),
      },
    },
    async (req) =>
      kb.save(
        await member(req),
        req.params.site_id,
        req.body,
        req.params.id,
        req.body.expected_version,
      ),
  );
  app.get<{ Params: { workspace_id: string; site_id: string } }>(
    `${prefix}/sites/:site_id/ai`,
    { schema: { params: siteParams } },
    async (req) => ai.settings(await member(req), req.params.site_id),
  );
  app.put<{
    Params: { workspace_id: string; site_id: string };
    Body: { enabled: boolean; provider: string; call_limit: number };
  }>(
    `${prefix}/sites/:site_id/ai`,
    {
      schema: {
        params: siteParams,
        body: object({
          enabled: Type.Boolean(),
          provider: Type.Union([Type.Literal("codex"), Type.Literal("grok")]),
          call_limit: Type.Integer({ minimum: 1, maximum: 100000 }),
        }),
      },
    },
    async (req) =>
      ai.configure(await member(req), req.params.site_id, req.body),
  );
  app.post<{
    Params: { workspace_id: string; id: string };
    Body: { request_key: string };
  }>(
    `${prefix}/conversations/:id/copilot`,
    {
      schema: {
        params: object({ workspace_id: UUID, id: UUID }),
        body: object({ request_key: UUID }),
      },
    },
    async (req, reply) =>
      reply
        .code(202)
        .send(
          await ai.request(
            await member(req),
            req.params.id,
            req.body.request_key,
          ),
        ),
  );
  app.get<{ Params: { workspace_id: string; id: string } }>(
    `${prefix}/ai/runs/:id`,
    { schema: { params: object({ workspace_id: UUID, id: UUID }) } },
    async (req) => ai.get(await member(req), req.params.id),
  );
}
