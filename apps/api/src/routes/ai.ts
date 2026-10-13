import type { FastifyInstance, FastifyRequest } from "fastify";
import { Type } from "@sinclair/typebox";
import type { Pool } from "pg";
import {
  UUID,
  object,
  requireRole,
} from "../../../../packages/contracts/src/common.js";
import { getMember, type AuthInstance } from "../plugins/auth.js";
import { KnowledgeService } from "../../../../packages/domain/src/knowledge/service.js";
import {
  CredentialsService,
  type CredentialInput,
} from "../../../../packages/domain/src/ai/credentials.js";
import type { AIService } from "../../../../packages/domain/src/ai/service.js";
import type { AIRequestOptions } from "../../../../packages/domain/src/ports/ai-provider.js";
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
  const knowledgeMember = async (req: FastifyRequest) => {
    const actor = await member(req);
    requireRole(actor, "admin");
    return actor;
  };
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
  const anonymousActual = object({
    input_tokens: tokens,
    output_tokens: tokens,
    reasoning_tokens: tokens,
    attempts: Type.Integer({ minimum: 1, maximum: 1000 }),
    external_usage_id: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 256,
        pattern: "^[a-zA-Z0-9._:/-]{1,256}$",
      }),
    ),
  });
  app.post<{
    Params: { workspace_id: string; id: string };
    Body:
      | {
          kind: "settle";
          actual: {
            input_tokens: number;
            output_tokens: number;
            reasoning_tokens: number;
            attempts: number;
            external_usage_id?: string;
          };
        }
      | { kind: "release"; proof: "NOT_STARTED" | "PROVIDER_CONFIRMED_ZERO" }
      | { kind: "used"; acknowledge: true };
  }>(
    `${prefix}/ai/anonymous-records/:id/resolve`,
    {
      schema: {
        params: runParams,
        body: Type.Union([
          object({ kind: Type.Literal("settle"), actual: anonymousActual }),
          object({
            kind: Type.Literal("release"),
            proof: Type.Union([
              Type.Literal("NOT_STARTED"),
              Type.Literal("PROVIDER_CONFIRMED_ZERO"),
            ]),
          }),
          object({
            kind: Type.Literal("used"),
            acknowledge: Type.Literal(true),
          }),
        ]),
      },
    },
    async (req) => {
      await ai.reconcileAnonymous(await member(req), req.params.id, req.body);
      return { resolved: true };
    },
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
  type SiteParams = { workspace_id: string; site_id: string };
  type SuiteParams = SiteParams & { suite_id: string };
  const suiteParams = object({ ...siteParams.properties, suite_id: UUID });
  const fingerprint = Type.String({ pattern: "^[a-f0-9]{64}$" });
  const activationPrefix = `${prefix}/sites/:site_id/ai/activations`;
  app.post<{
    Params: SiteParams;
    Body: { questions: string[]; request_key: string };
  }>(
    activationPrefix,
    {
      schema: {
        params: siteParams,
        body: object({
          questions: Type.Array(
            Type.String({ minLength: 1, maxLength: 8000 }),
            { minItems: 20, maxItems: 20 },
          ),
          request_key: UUID,
        }),
      },
    },
    async (req, reply) =>
      reply
        .code(202)
        .send(
          await ai.beginActivation(
            await knowledgeMember(req),
            req.params.site_id,
            req.body,
          ),
        ),
  );
  app.get<{ Params: SuiteParams }>(
    `${activationPrefix}/:suite_id`,
    { schema: { params: suiteParams } },
    async (req) =>
      ai.activation(
        await knowledgeMember(req),
        req.params.site_id,
        req.params.suite_id,
      ),
  );
  app.post<{
    Params: SuiteParams & { case_id: string };
    Body: {
      label: "grounded" | "correct_handoff" | "bad";
      answer_sha256: string;
    };
  }>(
    `${activationPrefix}/:suite_id/cases/:case_id/review`,
    {
      schema: {
        params: object({ ...suiteParams.properties, case_id: UUID }),
        body: object({
          label: Type.Union([
            Type.Literal("grounded"),
            Type.Literal("correct_handoff"),
            Type.Literal("bad"),
          ]),
          answer_sha256: fingerprint,
        }),
      },
    },
    async (req) =>
      ai.reviewActivation(
        await knowledgeMember(req),
        req.params.site_id,
        req.params.suite_id,
        req.params.case_id,
        req.body,
      ),
  );
  app.post<{
    Params: SuiteParams;
    Body: { acknowledge: true; snapshot_sha256: string };
  }>(
    `${activationPrefix}/:suite_id/approve`,
    {
      schema: {
        params: suiteParams,
        body: object({
          acknowledge: Type.Literal(true),
          snapshot_sha256: fingerprint,
        }),
      },
    },
    async (req) =>
      ai.approveActivation(
        await knowledgeMember(req),
        req.params.site_id,
        req.params.suite_id,
        req.body,
      ),
  );
  app.put<{
    Params: SiteParams;
    Body: { enabled: boolean; expected_version: number };
  }>(
    `${prefix}/sites/:site_id/ai/autopilot`,
    {
      schema: {
        params: siteParams,
        body: object({
          enabled: Type.Boolean(),
          expected_version: Type.Integer({ minimum: 1 }),
        }),
      },
    },
    async (req) =>
      ai.configureAutopilot(
        await knowledgeMember(req),
        req.params.site_id,
        req.body,
      ),
  );
  app.post<{
    Params: { workspace_id: string; id: string };
    Body: { expected_version: number };
  }>(
    `${prefix}/conversations/:id/ai/resume`,
    {
      schema: {
        params: runParams,
        body: object({ expected_version: Type.Integer({ minimum: 1 }) }),
      },
    },
    async (req) =>
      ai.resume(await member(req), req.params.id, req.body.expected_version),
  );
  const source = object({
    title: Type.String({ minLength: 1, maxLength: 200 }),
    body: Type.String({ minLength: 1, maxLength: 100000 }),
    published: Type.Boolean(),
  });
  app.get<{ Params: { workspace_id: string; site_id: string } }>(
    `${prefix}/sites/:site_id/knowledge`,
    { schema: { params: siteParams } },
    async (req) => ({
      items: await kb.list(await knowledgeMember(req), req.params.site_id),
    }),
  );
  app.get<{ Params: { workspace_id: string; site_id: string; id: string } }>(
    `${prefix}/sites/:site_id/knowledge/:id`,
    {
      schema: {
        params: object({ workspace_id: UUID, site_id: UUID, id: UUID }),
      },
    },
    async (req) =>
      kb.get(await knowledgeMember(req), req.params.site_id, req.params.id),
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
    Body: { request_key: string } & AIRequestOptions;
  }>(
    `${prefix}/conversations/:id/copilot`,
    {
      schema: {
        params: object({ workspace_id: UUID, id: UUID }),
        body: object({
          request_key: UUID,
          purpose: Type.Optional(
            Type.Union([
              Type.Literal("draft"),
              Type.Literal("rephrase"),
              Type.Literal("translate"),
              Type.Literal("summary"),
            ]),
          ),
          message_id: Type.Optional(UUID),
          target_locale: Type.Optional(
            Type.Union([Type.Literal("en"), Type.Literal("ru")]),
          ),
        }),
      },
    },
    async (req, reply) =>
      reply.code(202).send(
        await ai.request(
          await member(req),
          req.params.id,
          req.body.request_key,
          {
            purpose: req.body.purpose,
            message_id: req.body.message_id,
            target_locale: req.body.target_locale,
          },
        ),
      ),
  );
  app.get<{ Params: { workspace_id: string; id: string } }>(
    `${prefix}/ai/runs/:id`,
    { schema: { params: object({ workspace_id: UUID, id: UUID }) } },
    async (req) => ai.get(await member(req), req.params.id),
  );
}
