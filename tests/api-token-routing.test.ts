import Fastify from "fastify";
import type { Pool } from "pg";
import { expect, test, vi } from "vitest";
import { getMember, type AuthInstance } from "../apps/api/src/plugins/auth.js";
import { DomainError } from "../packages/contracts/src/common.js";

const token = `osc_api_${"A".repeat(43)}`;
async function run(
  scope?: string,
  rejected = false,
  authorization = `Bearer ${token}`,
) {
  const app = Fastify();
  const getSession = vi.fn(async () => ({ user: { id: "cookie-owner" } }));
  const query = vi.fn(async () => ({
    rows: [{ id: "cookie-member", role: "owner", mode: "selfhosted" }],
  }));
  const authenticate = vi.fn(async () => {
    if (rejected) throw new DomainError(403, "API_TOKEN_SCOPE");
    return {
      kind: "member",
      userId: "token-agent",
      membershipId: "token-member",
      workspaceId: "workspace",
      role: "agent",
    } as const;
  });
  app.decorate("apiTokens", { authenticate });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof DomainError)
      return reply.code(error.status).send({ code: error.code });
    return reply.code(500).send({ code: "INTERNAL_ERROR" });
  });
  app.get(
    "/resource",
    { config: scope ? ({ apiTokenScope: scope } as any) : {} },
    async (request) =>
      getMember(
        { api: { getSession } } as unknown as AuthInstance,
        { query } as unknown as Pool,
        request,
        "workspace",
      ),
  );
  try {
    const response = await app.inject({
      url: "/resource",
      headers: { authorization, cookie: "valid-owner-cookie=fixture" },
    });
    return { response, getSession, query, authenticate };
  } finally {
    await app.close();
  }
}
test("API token is forbidden by default even alongside an Owner cookie", async () => {
  const result = await run();
  expect(result.response.statusCode).toBe(403);
  expect(result.response.json().code).toBe("API_TOKEN_FORBIDDEN");
  expect(result.getSession).not.toHaveBeenCalled();
  expect(result.authenticate).not.toHaveBeenCalled();
});
test("explicit route scope resolves only the token actor, ignoring a more powerful cookie", async () => {
  const result = await run("conversations:read");
  expect(result.response.statusCode).toBe(200);
  expect(result.response.json()).toMatchObject({
    userId: "token-agent",
    role: "agent",
  });
  expect(result.authenticate).toHaveBeenCalledWith(
    token,
    "workspace",
    "conversations:read",
  );
  expect(result.getSession).not.toHaveBeenCalled();
  expect(result.query).not.toHaveBeenCalled();
});
test("a rejected scope cannot fall back to the accompanying Owner cookie", async () => {
  const result = await run("reports:read", true);
  expect(result.response.statusCode).toBe(403);
  expect(result.response.json().code).toBe("API_TOKEN_SCOPE");
  expect(result.getSession).not.toHaveBeenCalled();
});
test("malformed token authorization cannot silently become cookie authentication", async () => {
  const result = await run("contacts:read", false, "Bearer osc_api_short");
  expect(result.response.statusCode).toBe(401);
  expect(result.getSession).not.toHaveBeenCalled();
  expect(result.authenticate).not.toHaveBeenCalled();
});

test("explicit catalog metadata grants only its exact method/path pairs", async () => {
  const { registerTokenBoundaries, apiTokenRoutes } = await import(
    "../apps/api/src/plugins/api-tokens.js"
  );
  const app = Fastify();
  registerTokenBoundaries(app);
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof DomainError)
      return reply.code(error.status).send({ code: error.code });
    return reply.code(500).send({ code: "INTERNAL_ERROR" });
  });
  for (const entry of apiTokenRoutes)
    app.route({
      method: entry.method as any,
      url: entry.path,
      handler: async (request) => ({
        scope: request.routeOptions.config.apiTokenScope,
      }),
    });
  for (const path of [
    "/api/auth/get-session",
    "/api/v1/workspaces",
    "/api/v1/setup",
    "/api/v1/account/security",
    "/api/v1/workspaces/:workspace_id/privacy/export",
    "/api/v1/workspaces/:workspace_id/api-tokens",
  ])
    app.get(path, { config: { apiTokenScope: "reports:read" } }, async () => ({
      leaked: true,
    }));
  try {
    expect(apiTokenRoutes).toHaveLength(25);
    expect(
      new Set(apiTokenRoutes.map((x) => `${x.method} ${x.path}`)).size,
    ).toBe(25);
    for (const entry of apiTokenRoutes) {
      const url = entry.path.replaceAll(/:[a-z_]+/g, "fixture");
      const response = await app.inject({
        method: entry.method as any,
        url,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.statusCode, `${entry.method} ${entry.path}`).toBe(200);
      expect(response.json().scope).toBe(entry.scope);
    }
    for (const url of [
      "/api/auth/get-session",
      "/api/v1/workspaces",
      "/api/v1/setup",
      "/api/v1/account/security",
      "/api/v1/workspaces/fixture/privacy/export",
      "/api/v1/workspaces/fixture/api-tokens",
    ]) {
      const response = await app.inject({
        url,
        headers: { authorization: `Bearer ${token}`, cookie: "owner=fixture" },
      });
      expect(response.statusCode, url).toBe(403);
      expect(response.json().code).toBe("API_TOKEN_FORBIDDEN");
    }
    expect(
      (
        await app.inject({
          method: "HEAD",
          url: "/api/v1/workspaces/fixture/reports",
          headers: { authorization: `Bearer ${token}` },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          url: "/api/auth/get-session",
          headers: {
            authorization: "Bearer osc_api_short",
            cookie: "owner=fixture",
          },
        })
      ).statusCode,
    ).toBe(401);
  } finally {
    await app.close();
  }
});
