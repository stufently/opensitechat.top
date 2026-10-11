import { afterAll, beforeAll, expect, test } from "vitest";
import { Pool } from "pg";
import { migrate } from "../../packages/db/src/migrate.js";
import { buildApp } from "../../apps/api/src/app.js";
import { testConfig } from "../../packages/test-support/src/config.js";
const config = testConfig();
const pool = new Pool({ connectionString: config.migrationUrl });
beforeAll(async () => {
  await migrate(config.migrationUrl, [
    config.tenantUrl,
    config.authUrl,
    config.jobUrl,
    config.realtimeUrl,
  ]);
});
afterAll(async () => {
  await pool.end();
});
test("live remains available while database schema readiness rejects an incompatible migration", async () => {
  const app = await buildApp(config);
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
