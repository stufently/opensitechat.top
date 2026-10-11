import { beforeAll, test, expect } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { migrate } from "../../packages/db/src/migrate.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
const c = testConfig();
beforeAll(() =>
  migrate(c.migrationUrl, [c.tenantUrl, c.authUrl, c.jobUrl, c.realtimeUrl]),
);
test("inbox HTTP requests without optional tag filters list an empty workspace", async () => {
  const f = await memberFixture(),
    app = await buildApp(c, new Map());
  try {
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: { origin: c.publicUrl },
      payload: { email: f.email, password: f.password },
    });
    const cookie = login.cookies.map((x) => `${x.name}=${x.value}`).join(";");
    const result = await app.inject({
      url: `/api/v1/workspaces/${f.actor.workspaceId}/conversations?status=open&limit=30`,
      headers: { cookie },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ items: [], next_cursor: null });
  } finally {
    await app.close();
  }
});
