import { afterAll, beforeAll, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { buildApp } from "../../apps/api/src/app.js";
import {
  renewSetupToken,
  resumeOperations,
} from "../../apps/api/src/cli/setup.js";
import { spawn } from "node:child_process";
import {
  readOperationsState,
  writeOperationsState,
  type OperationsState,
} from "../../packages/contracts/src/operations.js";
import { acquireOperationLock } from "../../scripts/operations/runtime.js";

const db = attachmentDatabase();
let directory: string;
beforeAll(async () => {
  await db.start();
  directory = await mkdtemp("/var/tmp/osc-setup-operations-");
});
afterAll(async () => {
  await db.stop();
  await rm(directory, { recursive: true, force: true });
});
const owner = () => ({
  email: `setup-${randomUUID()}@example.test`,
  password: "Strong-setup-password!42",
  name: "Owner",
  workspace_name: "Setup workspace",
});
test("fresh readiness waits for Owner setup; maintenance and malformed state fail closed while liveness survives", async () => {
  const path = join(directory, "state.json");
  const config = { ...db.config, operationsStatePath: path };
  const app = await buildApp(config, new Map());
  try {
    expect((await app.inject("/health/ready")).statusCode).toBe(503);
    const state = {
      schema_version: 1,
      installation_id: randomUUID(),
      operation_id: randomUUID(),
      kind: "install",
      stage: "awaiting_setup",
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    await writeFile(path, JSON.stringify(state), { mode: 0o600 });
    expect((await app.inject("/api/v1/setup")).statusCode).toBe(200);
    const payload = owner();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/setup",
      headers: { "x-setup-token": config.setupToken },
      payload,
    });
    expect(setup.statusCode).toBe(201);
    expect((await app.inject("/health/ready")).statusCode).toBe(200);
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: { origin: config.publicUrl },
      payload: { email: payload.email, password: payload.password },
    });
    expect(login.statusCode).toBe(200);
    await writeFile(
      path,
      JSON.stringify({
        ...state,
        kind: "upgrade",
        stage: "failed",
        safe_error: "MIGRATION_FAILED",
      }),
    );
    expect((await app.inject("/health/ready")).statusCode).toBe(503);
    expect((await app.inject("/api/v1/workspaces")).statusCode).toBe(503);
    expect((await app.inject("/api/auth/sign-in/email")).statusCode).toBe(503);
    expect((await app.inject("/health/live")).statusCode).toBe(200);
    await writeFile(path, "{broken");
    expect((await app.inject("/health/ready")).statusCode).toBe(503);
    expect((await app.inject("/api/v1/setup")).statusCode).toBe(503);
    expect((await app.inject("/health/live")).statusCode).toBe(200);
  } finally {
    await app.close();
  }
});
test("persisted setup expiry survives restart and concurrent setup consumes the token once", async () => {
  await db.root.query("DELETE FROM installation WHERE id=1");
  let app = await buildApp(db.config, new Map());
  try {
    const status = (await app.inject("/api/v1/setup")).json();
    expect(status).toMatchObject({
      installed: false,
      setup_token_expired: false,
    });
    expect(new Date(status.setup_expires_at).getTime()).toBeGreaterThan(
      Date.now(),
    );
    await db.root.query(
      "UPDATE setup_bootstrap SET expires_at=now()-interval '1 second' WHERE id=1",
    );
    await app.close();
    app = await buildApp(db.config, new Map());
    const expired = await app.inject({
      method: "POST",
      url: "/api/v1/setup",
      headers: { "x-setup-token": db.config.setupToken },
      payload: owner(),
    });
    expect(expired.statusCode).toBe(403);
    expect(expired.json().error.code).toBe("SETUP_TOKEN_EXPIRED");
    expect(
      (await db.root.query("SELECT count(*) FROM installation")).rows[0].count,
    ).toBe("0");
    const renewed = "new-private-setup-token-" + randomUUID();
    await renewSetupToken(db.auth, renewed);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/setup",
          headers: { "x-setup-token": db.config.setupToken },
          payload: owner(),
        })
      ).statusCode,
    ).toBe(403);
    const results = await Promise.all(
      [owner(), owner()].map((payload) =>
        app.inject({
          method: "POST",
          url: "/api/v1/setup",
          headers: { "x-setup-token": renewed },
          payload,
        }),
      ),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(
      (
        await db.root.query(
          "SELECT count(*) FROM installation WHERE owner_id IS NOT NULL",
        )
      ).rows[0].count,
    ).toBe("1");
    await expect(
      renewSetupToken(db.auth, "refused-token-" + randomUUID()),
    ).rejects.toThrow("ALREADY_INSTALLED");
  } finally {
    await app.close();
  }
});
test("a restarted worker waits behind persisted failed state without opening database connections and exits on SIGTERM", async () => {
  const path = join(directory, "worker-state.json");
  await writeFile(
    path,
    JSON.stringify({
      schema_version: 1,
      installation_id: randomUUID(),
      operation_id: randomUUID(),
      kind: "upgrade",
      stage: "failed",
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  const application = "osc-own-worker-" + randomUUID();
  const tagged = (value: string) => {
    const url = new URL(value);
    url.searchParams.set("application_name", application);
    return url.href;
  };
  const c = db.config;
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "apps/worker/src/main.ts"],
    {
      env: {
        PATH: process.env.PATH,
        TMPDIR: "/var/tmp",
        PUBLIC_URL: c.publicUrl,
        DATABASE_URL: tagged(c.tenantUrl),
        AUTH_DATABASE_URL: tagged(c.authUrl),
        JOB_DATABASE_URL: tagged(c.jobUrl),
        REALTIME_DATABASE_URL: tagged(c.realtimeUrl),
        AUTH_SECRET: c.authSecret,
        CREDENTIAL_MASTER_KEY: c.masterKey,
        SESSION_HASH_KEY: c.hashingKey,
        SETUP_TOKEN: c.setupToken,
        OPERATIONS_STATE_PATH: path,
        STORAGE_PATH: directory,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (data) => {
    stderr += data.toString();
  });
  const closed = new Promise<number | null>((resolve) =>
    child.once("close", (code) => resolve(code)),
  );
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Worker did not reach maintenance barrier")),
        5000,
      );
      child.once("error", reject);
      child.stdout.on("data", (data) => {
        if (data.toString().includes("Worker paused for maintenance")) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    expect(
      (
        await db.root.query(
          "SELECT count(*) FROM pg_stat_activity WHERE application_name=$1",
          [application],
        )
      ).rows[0].count,
    ).toBe("0");
    expect(stderr).toBe("");
    child.kill("SIGTERM");
    expect(
      await Promise.race([
        closed,
        new Promise((resolve) => setTimeout(() => resolve("timeout"), 3000)),
      ]),
    ).toBe(0);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await closed;
  }
});
test("explicit restore resume cannot overwrite an operation while its host or database lock is held", async () => {
  if (
    !(await db.root.query("SELECT owner_id FROM installation WHERE id=1"))
      .rows[0]?.owner_id
  ) {
    const owner = await db.member();
    await db.root.query(
      "INSERT INTO installation(id,claim,owner_id,workspace_id)VALUES(1,$1,$2,$3)",
      [randomUUID(), owner.actor.userId, owner.actor.workspaceId],
    );
  }
  const path = join(directory, "resume-state.json");
  const state: OperationsState = {
    schema_version: 1,
    installation_id: randomUUID(),
    operation_id: randomUUID(),
    kind: "restore",
    stage: "verifying",
    started_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  await writeOperationsState(path, state);
  const hostLock = await acquireOperationLock(directory);
  try {
    await expect(resumeOperations(db.auth, path)).rejects.toThrow(
      "OPERATION_BUSY",
    );
  } finally {
    await hostLock.release();
  }
  expect(await readOperationsState(path)).toEqual(state);
  const client = await db.root.connect();
  try {
    await client.query("SELECT pg_advisory_lock(710090)");
    await expect(resumeOperations(db.auth, path)).rejects.toThrow(
      "OPERATION_BUSY",
    );
    expect(await readOperationsState(path)).toEqual(state);
  } finally {
    await client.query("SELECT pg_advisory_unlock(710090)");
    client.release();
  }
  expect(await readOperationsState(path)).toEqual(state);
  await expect(resumeOperations(db.auth, path)).rejects.toThrow(
    "HOST_REPLAY_REQUIRED",
  );
  expect(await readOperationsState(path)).toEqual(state);
  // db.root stands for the trusted localhost operator (scripts/operations.ts).
  // The no-history privacy_requires_replay() result is the actual PG function.
  // Real journal replay is covered by privacy-operations and restore tests.
  expect(
    (await db.root.query("SELECT privacy_requires_replay() AS required"))
      .rows[0]?.required,
  ).toBe(false);
  expect(
    await resumeOperations(db.root, path, { databaseClearance: true }),
  ).toBe(state.operation_id);
  const cleared = await readOperationsState(path);
  expect(cleared?.operation_id).toBe(state.operation_id);
  expect(cleared?.stage).toBe("idle");
  await expect(resumeOperations(db.auth, path)).rejects.toThrow(
    "HOST_REPLAY_REQUIRED",
  );
  expect(await readOperationsState(path)).toEqual(cleared);
});
test("SIGTERM during worker schema initialization is retained and prevents the next startup stage", async () => {
  const path = join(directory, "startup-state.json");
  await writeOperationsState(path, {
    schema_version: 1,
    installation_id: randomUUID(),
    operation_id: randomUUID(),
    kind: "install",
    stage: "idle",
    started_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  const application = "osc-own-startup-" + randomUUID();
  const tagged = (value: string) => {
    const url = new URL(value);
    url.searchParams.set("application_name", application);
    return url.href;
  };
  const c = db.config;
  const lock = await db.root.connect();
  await lock.query("BEGIN");
  await lock.query("LOCK TABLE schema_migrations IN ACCESS EXCLUSIVE MODE");
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "apps/worker/src/main.ts"],
    {
      env: {
        PATH: process.env.PATH,
        TMPDIR: "/var/tmp",
        PUBLIC_URL: c.publicUrl,
        DATABASE_URL: tagged(c.tenantUrl),
        AUTH_DATABASE_URL: tagged(c.authUrl),
        JOB_DATABASE_URL: tagged(c.jobUrl),
        REALTIME_DATABASE_URL: tagged(c.realtimeUrl),
        AUTH_SECRET: c.authSecret,
        CREDENTIAL_MASTER_KEY: c.masterKey,
        SESSION_HASH_KEY: c.hashingKey,
        SETUP_TOKEN: c.setupToken,
        OPERATIONS_STATE_PATH: path,
        STORAGE_PATH: directory,
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const closed = new Promise<number | null>((resolve) =>
    child.once("close", (code) => resolve(code)),
  );
  let unlocked = false;
  try {
    const deadline = Date.now() + 5000;
    while (
      !(
        await db.root.query(
          "SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'",
          [application],
        )
      ).rows.length
    ) {
      if (Date.now() > deadline)
        throw new Error("Worker did not reach the locked schema query");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    child.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 100));
    await lock.query("ROLLBACK");
    unlocked = true;
    expect(
      await Promise.race([
        closed,
        new Promise((resolve) => setTimeout(() => resolve("timeout"), 3000)),
      ]),
    ).toBe(0);
    expect(stderr).toBe("");
    expect(
      (await db.root.query("SELECT to_regclass('pgboss.job')AS queue")).rows[0]
        .queue,
    ).toBeNull();
  } finally {
    if (!unlocked) await lock.query("ROLLBACK");
    lock.release();
    if (child.exitCode === null) child.kill("SIGKILL");
    await closed;
  }
});
