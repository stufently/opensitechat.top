import { beforeAll, afterAll, expect, test } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { migrate } from "../../packages/db/src/migrate.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { testConfig } from "../../packages/test-support/src/config.js";
const c = testConfig(),
  root = new Pool({ connectionString: c.migrationUrl }),
  runtime = new Pool({ connectionString: c.tenantUrl, max: 1 });
const a = randomUUID(),
  b = randomUUID();
beforeAll(async () => {
  await migrate(c.migrationUrl, [
    c.tenantUrl,
    c.authUrl,
    c.jobUrl,
    c.realtimeUrl,
  ]);
  await root.query(
    "INSERT INTO workspaces(id,name,mode) VALUES ($1,$2,$3),($4,$5,$3)",
    [a, "A", "selfhosted", b, "B"],
  );
});
afterAll(async () => {
  await root.end();
  await runtime.end();
});
test("RLS excludes another tenant and pooled transaction context expires after commit and rollback", async () => {
  await withTenant(runtime, a, async (tx) => {
    expect(
      (await tx.query("SELECT id FROM workspaces")).rows.map((x) => x.id),
    ).toEqual([a]);
    expect(
      (await tx.query("SELECT * FROM workspaces WHERE id=$1", [b])).rows,
    ).toHaveLength(0);
  });
  expect((await runtime.query("SELECT * FROM workspaces")).rows).toHaveLength(
    0,
  );
  await expect(
    withTenant(runtime, a, async () => {
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect((await runtime.query("SELECT * FROM workspaces")).rows).toHaveLength(
    0,
  );
  await expect(
    withTenant(runtime, a, (tx) =>
      tx.query("INSERT INTO sites(workspace_id,name) VALUES($1,$2)", [
        b,
        "Foreign",
      ]),
    ),
  ).rejects.toThrow();
  const roles = await root.query(
    "SELECT rolname,rolsuper,rolbypassrls FROM pg_roles WHERE rolname IN ('osc_tenant','osc_auth','osc_job','osc_realtime')",
  );
  expect(roles.rows.every((x) => !x.rolsuper && !x.rolbypassrls)).toBe(true);
});
