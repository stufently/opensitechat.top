import { beforeAll, afterAll, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { buildApp } from "../../apps/api/src/app.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
const db = attachmentDatabase();
const config = db.config;
const root = db.root;
let app: Awaited<ReturnType<typeof buildApp>>;
beforeAll(async () => {
  await db.start();
  app = await buildApp(config);
});
afterAll(async () => {
  await app.close();
  await db.stop();
});
test("self-hosted setup creates one owner and public signup remains closed", async () => {
  await root.query("DELETE FROM installation WHERE id=1");
  const email = `owner-${randomUUID()}@example.test`;
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/setup",
    headers: { "x-setup-token": config.setupToken },
    payload: {
      email,
      password: "Strong-test-password!42",
      name: "Owner",
      workspace_name: "Test workspace",
    },
  });
  expect(response.statusCode).toBe(201);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/setup",
        headers: { "x-setup-token": config.setupToken },
        payload: {
          email: `other-${email}`,
          password: "Strong-test-password!42",
          name: "Other",
          workspace_name: "Other",
        },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        payload: {
          email: `public-${email}`,
          password: "Strong-test-password!42",
          name: "Public",
        },
      })
    ).statusCode,
  ).toBe(403);
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin: config.publicUrl },
    payload: { email, password: "Strong-test-password!42" },
  });
  expect(login.statusCode).toBe(200);
  const cookies = login.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  const ws = await app.inject({
    url: "/api/v1/workspaces",
    headers: { cookie: cookies },
  });
  expect(ws.statusCode).toBe(200);
  expect(ws.json().items).toHaveLength(1);
});
test("self-hosted signup rejects a trailing slash and percent-encoded path", async () => {
  for (const url of ["/api/auth/sign-up/email/", "/api/auth/sign-up/%65mail"]) {
    const result = await app.inject({
      method: "POST",
      url,
      payload: {
        email: `bypass-${randomUUID()}@example.test`,
        password: "Strong-test-password!42",
        name: "Bypass",
      },
    });
    expect(result.statusCode).toBe(403);
  }
});
test("a multibyte setup token is rejected without a server error", async () => {
  const result = await app.inject({
    method: "POST",
    url: "/api/v1/setup",
    headers: { "x-setup-token": "é".repeat(config.setupToken.length) },
    payload: {
      email: "invalid@example.test",
      password: "Strong-test-password!42",
      name: "Invalid",
      workspace_name: "Invalid",
    },
  });
  expect(result.statusCode).toBe(403);
});
