import { test, expect } from "vitest";
import { Pool } from "pg";
import { migrate, schemaReady } from "../../packages/db/src/migrate.js";
import { testConfig } from "../../packages/test-support/src/config.js";
const c = testConfig();
test("migration normalizes pre-existing runtime role privileges and detects checksum tampering", async () => {
  const root = new Pool({ connectionString: c.migrationUrl });
  try {
    await root.query("ALTER ROLE osc_tenant BYPASSRLS");
    await migrate(c.migrationUrl, [
      c.tenantUrl,
      c.authUrl,
      c.jobUrl,
      c.realtimeUrl,
    ]);
    expect(
      (
        await root.query(
          "SELECT rolbypassrls FROM pg_roles WHERE rolname='osc_tenant'",
        )
      ).rows[0].rolbypassrls,
    ).toBe(false);
    const prior = (
      await root.query(
        "SELECT checksum FROM schema_migrations WHERE version='0001-system.sql'",
      )
    ).rows[0].checksum;
    try {
      await root.query(
        "UPDATE schema_migrations SET checksum='tampered'WHERE version='0001-system.sql'",
      );
      expect(await schemaReady(root)).toBe(false);
    } finally {
      await root.query(
        "UPDATE schema_migrations SET checksum=$1 WHERE version='0001-system.sql'",
        [prior],
      );
    }
  } finally {
    await root.query("ALTER ROLE osc_tenant NOBYPASSRLS");
    await root.end();
  }
});
