import type { FastifyInstance, FastifyRequest } from "fastify";
import { Type } from "@sinclair/typebox";
import type { Pool } from "pg";
import { UUID, object } from "../../../../packages/contracts/src/common.js";
import { getMember, type AuthInstance } from "../plugins/auth.js";
import { KnowledgeService } from "../../../../packages/domain/src/knowledge/service.js";
import {
  CredentialsService,
  type CredentialInput,
} from "../../../../packages/domain/src/ai/credentials.js";
import type { AIService } from "../../../../packages/domain/src/ai/service.js";
export async function registerAI(
  app: FastifyInstance,
  auth: AuthInstance,
  authPool: Pool,
  pool: Pool,
  ai: AIService,
  masterKey: string,
) {
  const credentials = new CredentialsService(
    pool,
    new Map([[1, masterKey]]),
    1,
  );
  const kb = new KnowledgeService(pool),
    prefix = "/api/v1/workspaces/:workspace_id";
  const member = (req: FastifyRequest) =>
    getMember(
      auth,
      authPool,
      req,
      (req.params as { workspace_id: string }).workspace_id,
    );
  const workspaceParams = object({ workspace_id: UUID });
  const runParams = object({ workspace_id: UUID, id: UUID });
  const funding = Type.Union([
    Type.Literal("byok"),
    Type.Literal("selfhosted"),
    Type.Literal("platform"),
  ]);
  const micros = Type.String({ pattern: "^(0|[1-9][0-9]{0,18})$" });
  app.get(
    `${prefix}/ai/usage`,
    { schema: { params: workspaceParams } },
    async (req) => ai.usage(await member(req)),
  );
  app.get<{
    Querystring: {
      site_id: string;
      funding: "byok" | "selfhosted" | "platform";
    };
  }>(
    `${prefix}/ai/budget`,
    {
      schema: {
        params: workspaceParams,
        querystring: object({ site_id: UUID, funding }),
      },
    },
    async (req) =>
      ai.budgetSummary(await member(req), req.query.site_id, req.query.funding),
  );
  app.put<{
    Body: {
      site_id: string | null;
      funding: "byok" | "selfhosted";
      daily_limit_micros: string;
      monthly_limit_micros: string;
      expected_version: number;
    };
  }>(
    `${prefix}/ai/budget`,
    {
      schema: {
        params: workspaceParams,
        body: object({
          site_id: Type.Union([UUID, Type.Null()]),
          funding: Type.Union([
            Type.Literal("byok"),
            Type.Literal("selfhosted"),
          ]),
          daily_limit_micros: micros,
          monthly_limit_micros: micros,
          expected_version: Type.Integer({ minimum: 0 }),
        }),
      },
    },
    async (req) =>
      ai.configureBudget(await member(req), req.body.site_id, req.body),
  );
  const tokens = Type.Integer({ minimum: 0, maximum: 1e12 });
  const actual = object({
    input_tokens: tokens,
    output_tokens: tokens,
    reasoning_tokens: tokens,
    attempts: Type.Integer({ minimum: 1, maximum: 1000 }),
    external_usage_id: Type.Optional(Type.String({ maxLength: 256 })),
  });
  app.post<{
    Params: { workspace_id: string; id: string };
    Body: {
      actual: {
        input_tokens: number;
        output_tokens: number;
        reasoning_tokens: number;
        attempts: number;
        external_usage_id?: string;
      } | null;
      proof:
        | "PROVIDER_USAGE"
        | "CONFIRMED_ZERO"
        | "ACKNOWLEDGED_DUPLICATE_COST_RISK";
      reason: string;
      acknowledge_duplicate_cost_risk: true;
    };
  }>(
    `${prefix}/ai/runs/:id/resolve`,
    {
      schema: {
        params: runParams,
        body: object({
          actual: Type.Union([actual, Type.Null()]),
          proof: Type.Union([
            Type.Literal("PROVIDER_USAGE"),
            Type.Literal("CONFIRMED_ZERO"),
            Type.Literal("ACKNOWLEDGED_DUPLICATE_COST_RISK"),
          ]),
          reason: Type.String({ minLength: 1, maxLength: 1000 }),
          acknowledge_duplicate_cost_risk: Type.Literal(true),
        }),
      },
    },
    async (req) =>
      ai.resolveUnknown(await member(req), req.params.id, req.body),
  );
  app.get(
    `${prefix}/ai/credentials`,
    { schema: { params: workspaceParams } },
    async (req) => ({ items: await credentials.list(await member(req)) }),
  );
  const credentialBody = object({
    provider: Type.String({ minLength: 1, maxLength: 120 }),
    type: Type.Literal("api_key"),
    secret: Type.String({ minLength: 1, maxLength: 4096 }),
  });
  app.post<{ Body: CredentialInput }>(
    `${prefix}/ai/credentials`,
    { schema: { params: workspaceParams, body: credentialBody } },
    async (req, reply) =>
      reply.code(201).send(await credentials.put(await member(req), req.body)),
  );
  app.put<{
    Params: { workspace_id: string; id: string };
    Body: CredentialInput & { expected_version: number };
  }>(
    `${prefix}/ai/credentials/:id`,
    {
      schema: {
        params: runParams,
        body: object({
          ...credentialBody.properties,
          expected_version: Type.Integer({ minimum: 1 }),
        }),
      },
    },
    async (req) =>
      credentials.put(await member(req), { ...req.body, id: req.params.id }),
  );
  app.delete<{
    Params: { workspace_id: string; id: string };
    Body: { expected_version: number };
  }>(
    `${prefix}/ai/credentials/:id`,
    {
      schema: {
        params: runParams,
        body: object({ expected_version: Type.Integer({ minimum: 1 }) }),
      },
    },
    async (req) => {
      await credentials.remove(
        await member(req),
        req.params.id,
        req.body.expected_version,
      );
      return { deleted: true };
    },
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
