import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { escapeIdentifier } from "pg";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { buildApp } from "../../apps/api/src/app.js";
import { writeOperationsState } from "../../packages/contracts/src/operations.js";

test("gated upgrade preflight checks actual API runtime pools while readiness and traffic remain closed", async () => {
  const db = attachmentDatabase();
  await db.start();
  const directory = await mkdtemp("/var/tmp/osc-own-runtime-health-");
  const path = join(directory, "state.json");
  const now = new Date().toISOString();
  const state = {
    schema_version: 1 as const,
    installation_id: randomUUID(),
    operation_id: randomUUID(),
    kind: "install" as const,
    stage: "awaiting_setup" as const,
    started_at: now,
    updated_at: now,
  };
  await writeOperationsState(path, state);
  const app = await buildApp(
    { ...db.config, operationsStatePath: path },
    new Map(),
  );
  const role = escapeIdentifier(
    decodeURIComponent(new URL(db.config.authUrl).username),
  );
  try {
    expect((await app.inject("/health/runtime")).statusCode).toBe(503);
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/setup",
      headers: { "x-setup-token": db.config.setupToken },
      payload: {
        email: `probe-${randomUUID()}@example.test`,
        password: "Strong-runtime-health-password!42",
        name: "Owner",
        workspace_name: "Runtime probe",
      },
    });
    expect(setup.statusCode).toBe(201);
    await writeOperationsState(path, {
      ...state,
      kind: "upgrade",
      stage: "verifying",
    });
    expect((await app.inject("/health/live")).statusCode).toBe(200);
    expect((await app.inject("/health/runtime")).statusCode).toBe(200);
    expect((await app.inject("/health/ready")).statusCode).toBe(503);
    expect((await app.inject("/api/v1/setup")).statusCode).toBe(503);
    await db.root.query(`REVOKE SELECT ON installation FROM ${role}`);
    expect((await app.inject("/health/live")).statusCode).toBe(200);
    expect((await app.inject("/health/runtime")).statusCode).toBe(503);
    expect(
      (await db.root.query("SELECT owner_id FROM installation WHERE id=1"))
        .rows[0].owner_id,
    ).toBeTruthy();
  } finally {
    await db.root.query(`GRANT SELECT ON installation TO ${role}`);
    await app.close();
    await db.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
