import { afterAll, beforeAll, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import { applySetCookies } from "better-auth/cookies";
import { buildApp } from "../../apps/api/src/app.js";
import { apiTokenRoutes } from "../../apps/api/src/plugins/api-tokens.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import type { Member } from "../../packages/contracts/src/common.js";
import type { APITokenScope } from "../../packages/contracts/src/integrations.js";

const db = attachmentDatabase();
let app: FastifyInstance;
beforeAll(async () => {
  await db.start();
  app = await buildApp(db.config, new Map(), undefined, {
    webhookPort: {
      async validate() {},
      async post(input) {
        return (await input.preSend())
          ? { status: "sent" }
          : { status: "suppressed" };
      },
    },
  });
});
afterAll(async () => {
  await app?.close();
  await db.stop();
});
async function login(actor: Member) {
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [actor.userId])
  ).rows[0].email;
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin: db.config.publicUrl },
    payload: { email, password: "Strong-fixture-password!42" },
  });
  expect(response.statusCode).toBe(200);
  const headers = new Headers();
  applySetCookies(headers, response.headers["set-cookie"] as string[]);
  return { cookie: headers.get("cookie")!, origin: db.config.publicUrl };
}
async function fixture() {
  const actor = (await db.member()).actor;
  return {
    actor,
    headers: await login(actor),
    prefix: `/api/v1/workspaces/${actor.workspaceId}`,
  };
}
async function issue(
  f: Awaited<ReturnType<typeof fixture>>,
  scopes: APITokenScope[],
) {
  const response = await app.inject({
    method: "POST",
    url: `${f.prefix}/api-tokens`,
    headers: f.headers,
    payload: { name: "Scoped integration", scopes, expires_in_days: 7 },
  });
  expect(response.statusCode).toBe(201);
  expect(response.headers["cache-control"]).toBe("no-store");
  return response.json();
}
test("OpenAPI exposes every explicit scope and token boundary excludes auth, setup and administrative endpoints", async () => {
  await app.ready();
  const document = (await app.inject("/api/v1/openapi")).json();
  for (const route of apiTokenRoutes) {
    const path = route.path.replace(/:([a-z_]+)/g, "{$1}");
    const operation = document.paths[path]?.[route.method.toLowerCase()];
    expect(operation, route.path).toBeDefined();
    expect(operation["x-api-token-scope"]).toBe(route.scope);
    expect(operation.security).toContainEqual({ apiToken: [] });
  }
  const f = await fixture(),
    credential = await issue(f, ["conversations:read"]);
  for (const url of [
    "/api/v1/account/security",
    "/api/auth/get-session",
    "/api/v1/setup",
    `${f.prefix}/api-tokens`,
    `${f.prefix}/webhooks`,
    "/api/v1/openapi",
  ])
    expect(
      (
        await app.inject({
          url,
          headers: {
            ...f.headers,
            authorization: `Bearer ${credential.token}`,
          },
        })
      ).statusCode,
    ).toBe(403);
  expect(
    (
      await app.inject({
        method: "HEAD",
        url: `${f.prefix}/conversations`,
        headers: { authorization: `Bearer ${credential.token}` },
      })
    ).statusCode,
  ).toBe(403);
});
test("actual bearer identity cannot borrow Owner cookies, widen scope, cross workspace or survive revocation", async () => {
  const f = await fixture(),
    other = await fixture(),
    credential = await issue(f, ["conversations:read"]);
  const headers = { ...f.headers, authorization: `Bearer ${credential.token}` };
  expect(
    (await app.inject({ url: `${f.prefix}/conversations`, headers }))
      .statusCode,
  ).toBe(200);
  expect(
    (await app.inject({ url: `${f.prefix}/contacts`, headers })).statusCode,
  ).toBe(403);
  expect(
    (await app.inject({ url: `${other.prefix}/conversations`, headers }))
      .statusCode,
  ).toBe(401);
  expect(
    (
      await app.inject({
        url: `${f.prefix}/conversations`,
        headers: { ...f.headers, authorization: "Bearer osc_api_malformed" },
      })
    ).statusCode,
  ).toBe(401);
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: `${f.prefix}/api-tokens/${credential.id}`,
        headers: f.headers,
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (await app.inject({ url: `${f.prefix}/conversations`, headers }))
      .statusCode,
  ).toBe(401);
});
test("token mutations omit cookie CSRF only for explicitly scoped bearer routes; issuer downgrade cuts existing tokens", async () => {
  const f = await fixture(),
    credential = await issue(f, ["knowledge:write"]);
  const scoped = await app.inject({
    method: "POST",
    url: `${f.prefix}/sites/00000000-0000-4000-8000-000000000000/knowledge`,
    headers: { authorization: `Bearer ${credential.token}` },
    payload: { title: "Missing site", body: "Public source", published: false },
  });
  expect(scoped.statusCode).toBe(404);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${f.prefix}/api-tokens`,
        headers: { cookie: f.headers.cookie },
        payload: { name: "CSRF", scopes: ["conversations:read"] },
      })
    ).statusCode,
  ).toBe(403);
  await db.root.query("UPDATE memberships SET role='agent' WHERE id=$1", [
    f.actor.membershipId,
  ]);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${f.prefix}/sites/00000000-0000-4000-8000-000000000000/knowledge`,
        headers: { authorization: `Bearer ${credential.token}` },
        payload: {
          title: "Missing site",
          body: "Public source",
          published: false,
        },
      })
    ).statusCode,
  ).toBe(401);
});
test("webhook administration returns secrets once, version guards writes and publishes the actual dual-signature cutover deadline", async () => {
  const f = await fixture();
  const created = await app.inject({
    method: "POST",
    url: `${f.prefix}/webhooks`,
    headers: f.headers,
    payload: {
      url: "https://receiver.example.test/hooks",
      event_types: ["message.created"],
    },
  });
  expect(created.statusCode).toBe(201);
  const endpoint = created.json();
  expect(endpoint.secret).toMatch(/^osc_wh_/);
  expect(endpoint.include_body).toBe(false);
  expect(endpoint.previous_valid_until).toBeNull();
  const list = await app.inject({
    url: `${f.prefix}/webhooks`,
    headers: f.headers,
  });
  expect(list.headers["cache-control"]).toBe("no-store");
  expect(JSON.stringify(list.json())).not.toContain(endpoint.secret);
  expect(
    (
      await app.inject({
        method: "PATCH",
        url: `${f.prefix}/webhooks/${endpoint.id}`,
        headers: f.headers,
        payload: { expected_version: endpoint.version + 1, include_body: true },
      })
    ).statusCode,
  ).toBe(409);
  const rotated = await app.inject({
    method: "POST",
    url: `${f.prefix}/webhooks/${endpoint.id}/rotate`,
    headers: f.headers,
    payload: { expected_version: endpoint.version },
  });
  expect(rotated.statusCode).toBe(200);
  expect(rotated.json().secret).not.toBe(endpoint.secret);
  expect(
    Date.parse(rotated.json().previous_valid_until) - Date.now(),
  ).toBeGreaterThan(23 * 3600000);
  const agent = (await db.member("agent", f.actor.workspaceId)).actor;
  expect(
    (
      await app.inject({
        url: `${f.prefix}/webhooks`,
        headers: await login(agent),
      })
    ).statusCode,
  ).toBe(403);
});
