import type { FastifyInstance as FastifyApp, FastifyRequest } from "fastify";
import {
  DomainError,
  type Member,
} from "../../../../packages/contracts/src/common.js";
import type { APITokenScope } from "../../../../packages/contracts/src/integrations.js";
export interface TokenAuthenticator {
  authenticate(
    raw: string,
    workspaceId: string,
    scope: APITokenScope,
  ): Promise<Member>;
}
declare module "fastify" {
  interface FastifySchema {
    "x-api-token-scope"?: APITokenScope;
  }
  interface FastifyInstance {
    factorLocks: import("pg").Pool;
  }
  interface FastifyContextConfig {
    apiTokenScope?: APITokenScope;
  }
  interface FastifyInstance {
    apiTokens: TokenAuthenticator;
  }
}
export const apiTokenRoutes: ReadonlyArray<{
  method: string;
  path: string;
  scope: APITokenScope;
}> = [
  {
    method: "GET",
    path: "/api/v1/workspaces/:workspace_id/conversations",
    scope: "conversations:read",
  },
  {
    method: "GET",
    path: "/api/v1/workspaces/:workspace_id/conversations/:id",
    scope: "conversations:read",
  },
  {
    method: "GET",
    path: "/api/v1/workspaces/:workspace_id/conversations/:id/events",
    scope: "conversations:read",
  },
  {
    method: "GET",
    path: "/api/v1/workspaces/:workspace_id/conversations/:id/messages",
    scope: "conversations:read",
  },
  {
    method: "POST",
    path: "/api/v1/workspaces/:workspace_id/conversations/:id/messages",
    scope: "conversations:write",
  },
  {
    method: "POST",
    path: "/api/v1/workspaces/:workspace_id/conversations/:id/assign",
    scope: "conversations:write",
  },
  {
    method: "POST",
    path: "/api/v1/workspaces/:workspace_id/conversations/:id/status",
    scope: "conversations:write",
  },
  {
    method: "POST",
    path: "/api/v1/workspaces/:workspace_id/conversations/:id/tags",
    scope: "conversations:write",
  },
  {
    method: "GET",
    path: "/api/v1/workspaces/:workspace_id/contacts",
    scope: "contacts:read",
  },
  {
    method: "GET",
    path: "/api/v1/workspaces/:workspace_id/contacts/:id",
    scope: "contacts:read",
  },
  {
    method: "PATCH",
    path: "/api/v1/workspaces/:workspace_id/contacts/:id",
    scope: "contacts:write",
  },
  {
    method: "GET",
    path: "/api/v1/workspaces/:workspace_id/sites/:site_id/knowledge",
    scope: "knowledge:read",
  },
  {
    method: "GET",
    path: "/api/v1/workspaces/:workspace_id/sites/:site_id/knowledge/gaps",
    scope: "knowledge:read",
  },
  {
    method: "GET",
    path: "/api/v1/workspaces/:workspace_id/sites/:site_id/knowledge/:id/versions",
    scope: "knowledge:read",
  },
  {
    method: "GET",
    path: "/api/v1/workspaces/:workspace_id/sites/:site_id/knowledge/imports/:id",
    scope: "knowledge:read",
  },
  {
    method: "POST",
    path: "/api/v1/workspaces/:workspace_id/sites/:site_id/knowledge",
    scope: "knowledge:write",
  },
  {
    method: "POST",
    path: "/api/v1/workspaces/:workspace_id/sites/:site_id/knowledge/versions",
    scope: "knowledge:write",
  },
  {
    method: "POST",
    path: "/api/v1/workspaces/:workspace_id/sites/:site_id/knowledge/:id/publish",
    scope: "knowledge:write",
  },
  {
    method: "POST",
    path: "/api/v1/workspaces/:workspace_id/sites/:site_id/knowledge/:id/unpublish",
    scope: "knowledge:write",
  },
  {
    method: "POST",
    path: "/api/v1/workspaces/:workspace_id/sites/:site_id/knowledge/imports",
    scope: "knowledge:write",
  },
  {
    method: "DELETE",
    path: "/api/v1/workspaces/:workspace_id/sites/:site_id/knowledge/:id",
    scope: "knowledge:write",
  },
  {
    method: "GET",
    path: "/api/v1/workspaces/:workspace_id/reports",
    scope: "reports:read",
  },
  {
    method: "GET",
    path: "/api/v1/workspaces/:workspace_id/reports.csv",
    scope: "reports:read",
  },
  {
    method: "GET",
    path: "/api/v1/workspaces/:workspace_id/sites/:site_id/knowledge/:id",
    scope: "knowledge:read",
  },
  {
    method: "PATCH",
    path: "/api/v1/workspaces/:workspace_id/sites/:site_id/knowledge/:id",
    scope: "knowledge:write",
  },
];
export function registerTokenBoundaries(app: FastifyApp) {
  app.addHook("onRoute", (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    const entry = apiTokenRoutes.find(
      (item) =>
        item.path === route.url &&
        methods.includes(item.method as (typeof methods)[number]),
    );
    if (route.schema?.["x-api-token-scope"]) {
      route.schema = { ...route.schema };
      delete route.schema["x-api-token-scope"];
      delete route.schema.security;
    }
    const config = { ...route.config };
    delete config.apiTokenScope;
    if (entry) {
      config.apiTokenScope = entry.scope;
      route.schema = {
        ...route.schema,
        security: [{ apiToken: [] }, { cookieAuth: [] }],
        "x-api-token-scope": entry.scope,
      };
    }
    route.config = config;
  });
  app.addHook("onRequest", async (request) => {
    if (
      request.headers.authorization &&
      /osc_api_/i.test(request.headers.authorization)
    ) {
      if (
        !/^Bearer osc_api_[A-Za-z0-9_-]{43}$/.test(
          request.headers.authorization,
        )
      )
        throw new DomainError(401, "INVALID_API_TOKEN");
      if (!request.routeOptions.config.apiTokenScope)
        throw new DomainError(403, "API_TOKEN_FORBIDDEN");
    }
  });
}
export async function tokenActor(
  request: FastifyRequest,
  workspaceId: string,
): Promise<Member> {
  const match = /^Bearer (osc_api_[A-Za-z0-9_-]{43})$/.exec(
    request.headers.authorization ?? "",
  );
  if (!match) throw new DomainError(401, "INVALID_API_TOKEN");
  const scope = request.routeOptions.config.apiTokenScope;
  if (!scope) throw new DomainError(403, "API_TOKEN_FORBIDDEN");
  if (!request.server.hasDecorator("apiTokens"))
    throw new DomainError(503, "API_TOKENS_UNAVAILABLE");
  return request.server.apiTokens.authenticate(match[1]!, workspaceId, scope);
}
export function hasScopedAPIToken(request: FastifyRequest) {
  return Boolean(
    request.routeOptions.config.apiTokenScope &&
      /^Bearer osc_api_[A-Za-z0-9_-]{43}$/.test(
        request.headers.authorization ?? "",
      ),
  );
}
