import { beforeAll, afterAll, test, expect } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { migrate } from "../../packages/db/src/migrate.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
const c = testConfig();
let app: Awaited<ReturnType<typeof buildApp>>;
beforeAll(async () => {
  await migrate(c.migrationUrl, [
    c.tenantUrl,
    c.authUrl,
    c.jobUrl,
    c.realtimeUrl,
  ]);
  app = await buildApp(c);
});
afterAll(() => app.close());
test("site administration enforces membership roles and protects cookie writes from foreign Origin", async () => {
  const owner = await memberFixture(),
    agent = await memberFixture("agent", owner.actor.workspaceId);
  const login = async (email: string, password: string) => {
    const r = await app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: { origin: c.publicUrl },
      payload: { email, password },
    });
    return r.cookies.map((x) => `${x.name}=${x.value}`).join("; ");
  };
  const cookie = await login(owner.email, owner.password),
    agentCookie = await login(agent.email, agent.password),
    url = `/api/v1/workspaces/${owner.actor.workspaceId}/sites`;
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers: { cookie, origin: "https://evil.example" },
        payload: { name: "Site" },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers: { cookie: agentCookie, origin: c.publicUrl },
        payload: { name: "Site" },
      })
    ).statusCode,
  ).toBe(403);
  const create = await app.inject({
    method: "POST",
    url,
    headers: { cookie, origin: c.publicUrl },
    payload: { name: "Site", origin: "http://localhost:5173" },
  });
  expect(create.statusCode).toBe(201);
  const sites = await app.inject({ url, headers: { cookie } });
  expect(sites.json().items).toHaveLength(1);
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers: { cookie, origin: c.publicUrl },
        payload: { name: "Invalid", origin: "invalid-domain" },
      })
    ).statusCode,
  ).toBe(422);
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers: { cookie, origin: c.publicUrl },
        payload: { name: "Site", undeclared_secret: "bad" },
      })
    ).statusCode,
  ).toBe(400);
});
