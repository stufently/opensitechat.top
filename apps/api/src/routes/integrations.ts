import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { Type, type Static } from "@sinclair/typebox";
import { UUID, object } from "../../../../packages/contracts/src/common.js";
import {
  APITokenIssue,
  WebhookCreate,
  WebhookUpdate,
  WebhookVersion,
  WebhookRetry,
  API_TOKEN_SCOPES,
  WEBHOOK_EVENT_TYPES,
} from "../../../../packages/contracts/src/integrations.js";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import { APITokensService } from "../../../../packages/domain/src/integrations/tokens.js";
import { WebhooksService } from "../../../../packages/domain/src/integrations/webhooks.js";
import type { WebhookPort } from "../../../../packages/domain/src/ports/webhooks.js";
import { getMember, type AuthInstance } from "../plugins/auth.js";

export async function registerIntegrations(
  app: FastifyInstance,
  config: AppConfig,
  auth: AuthInstance,
  authPool: Pool,
  pool: Pool,
  port: WebhookPort,
) {
  const tokens = new APITokensService(pool, authPool, config),
    webhooks = new WebhooksService(pool, port, config);
  app.decorate("apiTokens", tokens);
  const prefix = "/api/v1/workspaces/:workspace_id",
    params = object({ workspace_id: UUID }),
    identified = object({ workspace_id: UUID, id: UUID });
  const member = (request: FastifyRequest) =>
    getMember(
      auth,
      authPool,
      request,
      (request.params as { workspace_id: string }).workspace_id,
    );
  app.addHook("onSend", async (request, reply) => {
    if (
      /\/(api-tokens|webhooks|webhook-deliveries)(?:\/|$)/.test(
        request.routeOptions.url ?? "",
      )
    )
      reply.header("cache-control", "no-store");
  });
  app.get(
    `${prefix}/integrations/catalog`,
    { schema: { params } },
    async (request) => {
      const actor = await member(request);
      // Listing either administrative collection enforces the fresh role.
      await tokens.list(actor);
      return {
        api_token_scopes: API_TOKEN_SCOPES,
        webhook_event_types: WEBHOOK_EVENT_TYPES,
      };
    },
  );
  app.get(`${prefix}/api-tokens`, { schema: { params } }, async (request) => ({
    items: await tokens.list(await member(request)),
  }));
  app.post<{ Body: Static<typeof APITokenIssue> }>(
    `${prefix}/api-tokens`,
    { schema: { params, body: APITokenIssue } },
    async (request, reply) =>
      reply
        .code(201)
        .send(await tokens.issue(await member(request), request.body)),
  );
  app.delete<{ Params: { workspace_id: string; id: string } }>(
    `${prefix}/api-tokens/:id`,
    { schema: { params: identified } },
    async (request) => tokens.revoke(await member(request), request.params.id),
  );
  app.get(`${prefix}/webhooks`, { schema: { params } }, async (request) => ({
    items: await webhooks.list(await member(request)),
  }));
  app.post<{ Body: Static<typeof WebhookCreate> }>(
    `${prefix}/webhooks`,
    { schema: { params, body: WebhookCreate } },
    async (request, reply) =>
      reply
        .code(201)
        .send(await webhooks.create(await member(request), request.body)),
  );
  app.patch<{
    Params: { workspace_id: string; id: string };
    Body: Static<typeof WebhookUpdate>;
  }>(
    `${prefix}/webhooks/:id`,
    { schema: { params: identified, body: WebhookUpdate } },
    async (request) =>
      webhooks.update(await member(request), request.params.id, request.body),
  );
  app.delete<{
    Params: { workspace_id: string; id: string };
    Body: Static<typeof WebhookVersion>;
  }>(
    `${prefix}/webhooks/:id`,
    { schema: { params: identified, body: WebhookVersion } },
    async (request) =>
      webhooks.remove(
        await member(request),
        request.params.id,
        request.body.expected_version,
      ),
  );
  app.post<{
    Params: { workspace_id: string; id: string };
    Body: Static<typeof WebhookVersion>;
  }>(
    `${prefix}/webhooks/:id/rotate`,
    { schema: { params: identified, body: WebhookVersion } },
    async (request) =>
      webhooks.rotate(
        await member(request),
        request.params.id,
        request.body.expected_version,
      ),
  );
  app.get<{ Querystring: { endpoint_id?: string } }>(
    `${prefix}/webhook-deliveries`,
    {
      schema: {
        params,
        querystring: object({ endpoint_id: Type.Optional(UUID) }),
      },
    },
    async (request) => ({
      items: await webhooks.deliveries(
        await member(request),
        request.query.endpoint_id,
      ),
    }),
  );
  app.post<{
    Params: { workspace_id: string; id: string };
    Body: Static<typeof WebhookRetry>;
  }>(
    `${prefix}/webhook-deliveries/:id/retry`,
    { schema: { params: identified, body: WebhookRetry } },
    async (request) =>
      webhooks.retry(
        await member(request),
        request.params.id,
        request.body.idempotency_key,
      ),
  );
  app.addHook("onClose", async () => webhooks.stop());
}
