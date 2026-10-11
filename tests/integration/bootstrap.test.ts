import { afterAll, beforeAll, expect, test } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { randomUUID } from "node:crypto";
const db = attachmentDatabase();
const config = db.config;
const pool = db.root;
beforeAll(async () => {
  await db.start();
});
afterAll(async () => {
  await db.stop();
});
test("live remains available while database schema readiness rejects an incompatible migration", async () => {
  const app = await buildApp(config);
  if (!(await app.inject("/api/v1/setup")).json().installed) {
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/setup",
      headers: { "x-setup-token": config.setupToken },
      payload: {
        email: `bootstrap-${randomUUID()}@example.test`,
        password: "Strong-bootstrap-password!42",
        name: "Owner",
        workspace_name: "Readiness",
      },
    });
    expect(setup.statusCode).toBe(201);
  }
  expect((await app.inject("/health/live")).statusCode).toBe(200);
  expect((await app.inject("/health/ready")).statusCode).toBe(200);
  try {
    await pool.query(
      "INSERT INTO schema_migrations(version, checksum) VALUES ('9999-incompatible', 'test')",
    );
    expect((await app.inject("/health/ready")).statusCode).toBe(503);
    expect((await app.inject("/health/live")).statusCode).toBe(200);
  } finally {
    await pool.query(
      "DELETE FROM schema_migrations WHERE version='9999-incompatible'",
    );
  }
  await app.close();
});
