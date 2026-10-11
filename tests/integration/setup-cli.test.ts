import { expect, test } from "vitest";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { attachmentDatabase } from "../fixtures/attachment-database.js";

test("setup CLI emits one safe JSON document even when server logging is enabled", async () => {
  const db = attachmentDatabase();
  await db.start();
  const c = db.config;
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "apps/api/src/cli/setup.ts", "setup"],
    {
      env: {
        PATH: process.env.PATH,
        TMPDIR: "/var/tmp",
        LOG_LEVEL: "info",
        PUBLIC_URL: c.publicUrl,
        DATABASE_URL: c.tenantUrl,
        AUTH_DATABASE_URL: c.authUrl,
        JOB_DATABASE_URL: c.jobUrl,
        REALTIME_DATABASE_URL: c.realtimeUrl,
        AUTH_SECRET: c.authSecret,
        CREDENTIAL_MASTER_KEY: c.masterKey,
        SESSION_HASH_KEY: c.hashingKey,
        SETUP_TOKEN: c.setupToken,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (data) => {
    stdout += data.toString();
  });
  child.stderr.on("data", (data) => {
    stderr += data.toString();
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  try {
    child.stdin.end(
      JSON.stringify({
        setup_token: c.setupToken,
        email: `cli-${randomUUID()}@example.test`,
        password: "Strong-cli-password!42",
        name: "Owner",
        workspace_name: "CLI",
      }),
    );
    expect(await closed).toBe(0);
    expect(stderr).toBe("");
    const result = JSON.parse(stdout);
    expect(result).toEqual({
      ok: true,
      operation: "setup",
      workspace_id: expect.any(String),
    });
    expect(stdout).not.toContain(c.setupToken);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await closed;
    await db.stop();
  }
});
