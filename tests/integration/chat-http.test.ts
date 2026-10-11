import { beforeAll, test, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { buildApp } from "../../apps/api/src/app.js";
import { migrate } from "../../packages/db/src/migrate.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
const c = testConfig();
beforeAll(() =>
  migrate(c.migrationUrl, [c.tenantUrl, c.authUrl, c.jobUrl, c.realtimeUrl]),
);
test("widget HTTP bootstrap enforces origin and token; human reply is delivered without private note", async () => {
  const f = await memberFixture(),
    pool = new Pool({ connectionString: c.tenantUrl });
  const site = await new WorkspacesService(pool).createSite(f.actor, {
    name: "HTTP",
    origin: "http://localhost:5173",
  });
  await pool.end();
  const app = await buildApp(c);
  try {
    const bad = await app.inject({
      method: "POST",
      url: "/api/v1/widget/sessions",
      headers: { origin: "https://evil.test" },
      payload: { site_key: site.public_key },
    });
    expect(bad.statusCode).toBe(404);
    const session = await app.inject({
      method: "POST",
      url: "/api/v1/widget/sessions",
      headers: { origin: "http://localhost:5173" },
      payload: { site_key: site.public_key },
    });
    expect(session.statusCode).toBe(201);
    const visitorHeaders = {
      authorization: `Bearer ${session.json().token}`,
      origin: c.widgetUrl,
    };
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/widget/conversations",
      headers: { ...visitorHeaders, "idempotency-key": randomUUID() },
      payload: {
        first_message: {
          client_message_id: randomUUID(),
          body: "Hello support",
          attachment_ids: [],
        },
      },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().conversation.id;
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: { origin: c.publicUrl },
      payload: { email: f.email, password: f.password },
    });
    const cookie = login.cookies.map((x) => `${x.name}=${x.value}`).join(";"),
      headers = { cookie, origin: c.publicUrl };
    const prefix = `/api/v1/workspaces/${f.actor.workspaceId}/conversations/${id}`;
    const note = await app.inject({
      method: "POST",
      url: `${prefix}/messages`,
      headers,
      payload: {
        client_message_id: randomUUID(),
        body: "INTERNAL secret",
        visibility: "private",
        attachment_ids: [],
        expected_version: created.json().conversation.version,
      },
    });
    expect(note.statusCode).toBe(201);
    const reply = await app.inject({
      method: "POST",
      url: `${prefix}/messages`,
      headers,
      payload: {
        client_message_id: randomUUID(),
        body: "Hi visitor",
        attachment_ids: [],
        expected_version: note.json().conversation.version,
      },
    });
    expect(reply.statusCode).toBe(201);
    const history = await app.inject({
      url: `/api/v1/widget/conversations/${id}/events?cursor=0`,
      headers: visitorHeaders,
    });
    expect(history.statusCode).toBe(200);
    expect(history.body).toContain("Hi visitor");
    expect(history.body).not.toContain("INTERNAL");
    expect(
      (
        await app.inject({
          url: `/api/v1/widget/conversations/${id}/events?cursor=0`,
          headers: { origin: c.widgetUrl },
        })
      ).statusCode,
    ).toBe(401);
  } finally {
    await app.close();
  }
});
