import { beforeAll, afterAll, expect, it } from "vitest";
import { mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Pool } from "pg";
import sharp from "sharp";
import { hashPassword } from "better-auth/crypto";
import { createAuth } from "../../apps/api/src/plugins/auth.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { migrate } from "../../packages/db/src/migrate.js";
import {
  PostgresOperations,
  runPrivateCommand,
} from "../../scripts/operations/postgres.js";
import {
  acquireOperationLock,
  parseEnvironment,
} from "../../scripts/operations/runtime.js";
import {
  writeArchive,
  verifyArchive,
} from "../../scripts/operations/archive.js";
const exec = promisify(execFile),
  name = `osc-restore-${randomUUID()}`,
  password = randomUUID().replaceAll("-", "");
let root: string, admin: Pool, source: Pool, target: Pool, port: string;
let started = false;
let imageBytes: Buffer;
const runtimeRoles = ["osc_tenant", "osc_auth", "osc_job", "osc_realtime"];
const url = (db: string) =>
  `postgresql://postgres:${password}@127.0.0.1:${port}/${db}`;
beforeAll(async () => {
  imageBytes = await sharp({
    create: { width: 2, height: 3, channels: 3, background: "#123456" },
  })
    .png()
    .toBuffer();
  root = await mkdtemp("/var/tmp/osc-restore-pg-");
  await writeFile(
    join(root, "postgres.env"),
    `POSTGRES_PASSWORD=${password}\n`,
    { mode: 0o600 },
  );
  await exec("docker", [
    "run",
    "--detach",
    "--name",
    name,
    "--label",
    `io.opensitechat.test=${name}`,
    "--network",
    "bridge",
    "--publish",
    "127.0.0.1::5432",
    "--env-file",
    join(root, "postgres.env"),
    "pgvector/pgvector:pg17@sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d",
  ]);
  started = true;
  const mapping = (
    await exec("docker", ["port", name, "5432/tcp"])
  ).stdout.trim();
  port = mapping.split(":").at(-1)!;
  admin = new Pool({ connectionString: url("postgres") });
  for (let i = 0; ; i++) {
    try {
      await admin.query("SELECT 1");
      break;
    } catch (e) {
      if (i > 100) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  await admin.query("CREATE DATABASE source");
  await admin.query("CREATE DATABASE restored");
  await migrate(
    url("source"),
    runtimeRoles.map(
      (role) => `postgresql://${role}:${password}@127.0.0.1:${port}/source`,
    ),
  );
  source = new Pool({ connectionString: url("source"), max: 1 });
  target = new Pool({ connectionString: url("restored") });
}, 60000);
afterAll(async () => {
  await Promise.allSettled([source?.end(), target?.end(), admin?.end()]);
  if (started) await exec("docker", ["rm", "--force", name]);
  if (root) await rm(root, { recursive: true, force: true });
});
function ops(db: string) {
  return new PostgresOperations(url(db), async (tool, args, options) =>
    runPrivateCommand(
      "docker",
      [
        "exec",
        "-i",
        name,
        tool,
        ...[
          "-U",
          "postgres",
          ...args.map((x) => (x === "service=osc_operations" ? db : x)),
        ],
      ],
      options,
    ),
  );
}
it("accepts AI execution metadata without FORCE RLS only when runtime roles have no direct privileges", async () => {
  const p = ops("source");
  try {
    const tables = await source.query(
      "SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid=ANY($1::regclass[]) ORDER BY relname",
      [["public.ai_execution_slots", "public.ai_execution_turns"]],
    );
    expect(tables.rows).toEqual([
      {
        relname: "ai_execution_slots",
        relrowsecurity: false,
        relforcerowsecurity: false,
      },
      {
        relname: "ai_execution_turns",
        relrowsecurity: false,
        relforcerowsecurity: false,
      },
    ]);
    const grants = await source.query(
      "SELECT role,table_name FROM unnest($1::text[]) role CROSS JOIN unnest($2::text[]) table_name WHERE has_table_privilege(role,table_name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') OR has_any_column_privilege(role,table_name,'SELECT,INSERT,UPDATE,REFERENCES')",
      [
        runtimeRoles,
        ["public.ai_execution_slots", "public.ai_execution_turns"],
      ],
    );
    expect(grants.rows).toEqual([]);
    await expect(
      p.verify(await p.migrations(), false),
    ).resolves.toBeUndefined();
  } finally {
    await p.close();
  }
});
it("rejects an unrelated workspace table without FORCE RLS", async () => {
  const p = ops("source");
  await source.query("CREATE TABLE public.restore_unsafe(workspace_id uuid)");
  try {
    const migrations = await p.migrations();
    await expect(p.verify(migrations, false)).rejects.toMatchObject({
      code: "VERIFICATION_FAILED",
    });
    await source.query(
      "ALTER TABLE public.restore_unsafe ENABLE ROW LEVEL SECURITY",
    );
    await expect(p.verify(migrations, false)).rejects.toMatchObject({
      code: "VERIFICATION_FAILED",
    });
    await source.query(
      "ALTER TABLE public.restore_unsafe FORCE ROW LEVEL SECURITY",
    );
    await expect(p.verify(migrations, false)).resolves.toBeUndefined();
  } finally {
    await source.query("DROP TABLE public.restore_unsafe");
    await p.close();
  }
});
it.each(["ai_execution_slots", "ai_execution_turns"])(
  "rejects direct runtime and PUBLIC grants on technical table %s",
  async (table) => {
    const p = ops("source");
    try {
      const migrations = await p.migrations();
      for (const role of [...runtimeRoles, "PUBLIC"]) {
        for (const privilege of [
          "SELECT",
          "INSERT",
          "UPDATE",
          "DELETE",
          "TRUNCATE",
          "REFERENCES",
          "TRIGGER",
          "MAINTAIN",
          "SELECT(workspace_id)",
          "INSERT(workspace_id)",
          "UPDATE(workspace_id)",
          "REFERENCES(workspace_id)",
        ]) {
          await source.query(
            `GRANT ${privilege} ON public.${table} TO ${role}`,
          );
          try {
            await expect(p.verify(migrations, false)).rejects.toMatchObject({
              code: "VERIFICATION_FAILED",
            });
          } finally {
            await source.query(
              `REVOKE ${privilege} ON public.${table} FROM ${role}`,
            );
          }
        }
      }
      await expect(p.verify(migrations, false)).resolves.toBeUndefined();
    } finally {
      await p.close();
    }
  },
);
it("rejects inherited column access to AI execution metadata", async () => {
  const p = ops("source");
  await source.query("CREATE ROLE osc_restore_metadata_reader NOLOGIN");
  try {
    await source.query(
      "GRANT SELECT(workspace_id) ON public.ai_execution_turns TO osc_restore_metadata_reader",
    );
    await source.query("GRANT osc_restore_metadata_reader TO osc_job");
    await expect(p.verify(await p.migrations(), false)).rejects.toMatchObject({
      code: "VERIFICATION_FAILED",
    });
  } finally {
    await source.query("REVOKE osc_restore_metadata_reader FROM osc_job");
    await source.query(
      "REVOKE SELECT(workspace_id) ON public.ai_execution_turns FROM osc_restore_metadata_reader",
    );
    await source.query("DROP ROLE osc_restore_metadata_reader");
    await p.close();
  }
});
it("preserves real canonical DB/private files, migrations, auth and FORCE RLS through a cold dump and fresh restore", async () => {
  const workspace = randomUUID(),
    other = randomUUID(),
    site = randomUUID(),
    visitor = randomUUID(),
    conversation = randomUUID(),
    message = randomUUID(),
    attachment = randomUUID();
  const passwordHash = await hashPassword("Restore-password-fixture!42");
  await source.query(
    `INSERT INTO "user"(id,name,email,"emailVerified") VALUES('owner','Owner','owner@example.test',true)`,
  );
  await source.query(
    `INSERT INTO account(id,"accountId","providerId","userId",password)VALUES('account','owner','credential','owner',$1)`,
    [passwordHash],
  );
  await source.query(
    `INSERT INTO session(id,"expiresAt",token,"userId")VALUES('session',now()+interval'1 hour','test-session-hash','owner')`,
  );
  await source.query(
    `INSERT INTO workspaces(id,name,mode)VALUES($1,'Source','selfhosted'),($2,'Other','selfhosted')`,
    [workspace, other],
  );
  await source.query(
    `INSERT INTO memberships(workspace_id,user_id,role)VALUES($1,'owner','owner')`,
    [workspace],
  );
  await source.query(
    `INSERT INTO installation(id,claim,owner_id,workspace_id)VALUES(1,$1,'owner',$2)`,
    [randomUUID(), workspace],
  );
  await source.query(
    `INSERT INTO sites(id,workspace_id,name)VALUES($1,$2,'Site')`,
    [site, workspace],
  );
  await source.query(
    `INSERT INTO visitors(id,workspace_id,site_id)VALUES($1,$2,$3)`,
    [visitor, workspace, site],
  );
  await source.query(`SELECT set_config('app.workspace_id',$1,false)`, [
    workspace,
  ]);
  await source.query(
    `INSERT INTO conversations(id,workspace_id,site_id,visitor_id)VALUES($1,$2,$3,$4)`,
    [conversation, workspace, site, visitor],
  );
  await source.query(
    `INSERT INTO messages(id,workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id)VALUES($1,$2,$3,$4,1,1,'visitor','Public durable fixture',$5);`,
    [message, workspace, site, conversation, randomUUID()],
  );
  await source.query(
    `INSERT INTO messages(workspace_id,site_id,conversation_id,seq,sender_kind,visibility,body,client_message_id)VALUES($1,$2,$3,2,'agent','private','Private durable fixture',$4)`,
    [workspace, site, conversation, randomUUID()],
  );
  const bytes = imageBytes,
    sha = createHash("sha256").update(bytes).digest("hex");
  await source.query(
    `INSERT INTO attachments(id,workspace_id,site_id,visitor_id,uploader_scope,conversation_id,message_id,ordinal,state,declared_mime,mime,quarantine_key,ready_key,byte_size,sha256)VALUES($1,$2,$3,$4,'member',$5,$6,0,'attached','image/png','image/png','quarantine/object','ready/object', $7,$8)`,
    [
      attachment,
      workspace,
      site,
      visitor,
      conversation,
      message,
      bytes.length,
      sha,
    ],
  );
  await source.query(
    `INSERT INTO storage_reservations(workspace_id,attachment_id,amount,state)VALUES($1,$2,$3,'settled')`,
    [workspace, attachment, bytes.length],
  );
  await source.query(
    `INSERT INTO business_schedules(workspace_id,site_id,version,timezone,weekly,exceptions)VALUES($1,$2,1,'Europe/Berlin',$3,'[]')`,
    [
      workspace,
      site,
      JSON.stringify([{ day: 1, start: "09:00", end: "17:00" }]),
    ],
  );
  const staging = join(root, "snapshot");
  await mkdir(join(staging, "files/ready"), { recursive: true });
  await writeFile(join(staging, "files/ready/object"), bytes);
  await writeFile(
    join(staging, "installation-secrets.json"),
    JSON.stringify({
      AUTH_SECRET: "a".repeat(64),
      CREDENTIAL_MASTER_KEY: "b".repeat(64),
      SESSION_HASH_KEY: "c".repeat(64),
    }),
  );
  const p = ops("source"),
    lock = await p.lock();
  try {
    await p.verifyFiles(join(staging, "files"));
    await p.dump(join(staging, "database.dump"));
    const manifest = await p.manifest(staging, {
      installation_id: randomUUID(),
      image: `sha256:${"a".repeat(64)}`,
    });
    await writeFile(join(staging, "manifest.json"), JSON.stringify(manifest));
    await writeArchive(staging, join(root, "backup.tar"));
  } finally {
    await lock.release();
    await p.close();
  }
  const archive = await verifyArchive(join(root, "backup.tar"), {
    temporaryRoot: root,
  });
  try {
    const r = ops("restored");
    await r.restore(join(archive.staging, "database.dump"));
    await r.verify(archive.manifest.migrations, true);
    await r.verifyFiles(join(archive.staging, "files"));
    await r.close();
  } finally {
    await archive.cleanup();
  }
  expect(
    (await target.query("SELECT body FROM messages ORDER BY seq")).rows.map(
      (x) => x.body,
    ),
  ).toEqual(["Public durable fixture", "Private durable fixture"]);
  expect(
    (await target.query("SELECT password FROM account")).rows[0].password,
  ).toBe(passwordHash);
  expect(
    (await target.query("SELECT amount,state FROM storage_reservations"))
      .rows[0],
  ).toMatchObject({ amount: String(bytes.length), state: "settled" });
  expect(
    (await target.query("SELECT timezone,weekly FROM business_schedules"))
      .rows[0],
  ).toMatchObject({ timezone: "Europe/Berlin" });
  const tenant = new Pool({
    connectionString: url("restored").replace("postgres:", `osc_tenant:`),
  });
  try {
    const c = await tenant.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.workspace_id',$1,true)`, [other]);
      expect((await c.query("SELECT * FROM messages")).rowCount).toBe(0);
      await c.query("ROLLBACK");
      expect((await c.query("SELECT * FROM messages")).rowCount).toBe(0);
    } finally {
      c.release();
    }
  } finally {
    await tenant.end();
  }
  const authPool = new Pool({
    connectionString: url("restored").replace("postgres:", "osc_auth:"),
  });
  try {
    const config = {
      ...testConfig(),
      authUrl: url("restored").replace("postgres:", "osc_auth:"),
    };
    const signed = await createAuth(authPool, config).api.signInEmail({
      body: {
        email: "owner@example.test",
        password: "Restore-password-fixture!42",
      },
    });
    expect(signed.user.id).toBe("owner");
  } finally {
    await authPool.end();
  }
  expect(
    (await source.query("SELECT count(*) FROM messages")).rows[0].count,
  ).toBe("2");
}, 60000);
it("rejects an occupied restore database before executing pg_restore", async () => {
  const p = ops("source");
  try {
    await expect(p.restore(join(root, "absent.dump"))).rejects.toMatchObject({
      code: "TARGET_EXISTS",
    });
  } finally {
    await p.close();
  }
});
it("takes independent session advisory and OS locks; competing operation changes nothing", async () => {
  const a = ops("source"),
    b = ops("source");
  const held = await a.lock();
  try {
    await expect(b.lock()).rejects.toMatchObject({ code: "OPERATION_BUSY" });
  } finally {
    await held.release();
    await a.close();
    await b.close();
  }
  const directory = join(root, "locked");
  await mkdir(directory);
  const first = await acquireOperationLock(directory);
  try {
    await expect(acquireOperationLock(directory)).rejects.toMatchObject({
      code: "OPERATION_BUSY",
    });
  } finally {
    await first.release();
  }
  const again = await acquireOperationLock(directory);
  await again.release();
});
it("parses private environment literally and rejects ambiguous duplicate/malformed lines", () => {
  expect(
    parseEnvironment("AUTH_SECRET=$(touch /unowned)\nPUBLIC_HOST=`false`\n"),
  ).toEqual({ AUTH_SECRET: "$(touch /unowned)", PUBLIC_HOST: "`false`" });
  expect(() => parseEnvironment("A=1\nA=2")).toThrow();
  expect(() => parseEnvironment("export A=1")).toThrow();
});
it("cancels private tool without exposing its secret-bearing stdout/stderr", async () => {
  const file = join(root, "cancel-output"),
    abort = new AbortController();
  setTimeout(() => abort.abort(), 50);
  await expect(
    runPrivateCommand(
      process.execPath,
      ["-e", 'process.stderr.write("secret-fixture");setTimeout(()=>{},10000)'],
      { output: file, signal: abort.signal },
    ),
  ).rejects.toMatchObject({ code: "COMMAND_FAILED" });
});
it("quiesces writers before archive and leaves failed upgrade gated with its mandatory valid backup", async () => {
  const { backupInstallation, upgradeInstallation } = await import(
    "../../scripts/operations.js"
  );
  const { createInstallation } = await import(
    "../../scripts/operations/runtime.js"
  );
  const dir = join(root, "installed");
  await createInstallation(dir, {
    image: `sha256:${"a".repeat(64)}`,
    publicUrl: "https://restore.example.test",
    project: `osc-${randomUUID().slice(0, 8)}`,
    appOwned: false,
  });
  await mkdir(join(dir, "files/ready"), { recursive: true });
  await writeFile(join(dir, "files/ready/object"), imageBytes);
  const statePath = join(dir, "operations/state.json"),
    initial = JSON.parse(await readFile(statePath, "utf8"));
  await writeFile(statePath, JSON.stringify({ ...initial, stage: "idle" }));
  const calls: string[] = [],
    runtime = {
      async assertOwned() {
        calls.push("owned");
      },
      async runningServices() {
        return ["api", "worker", "proxy"];
      },
      async stopWriters() {
        calls.push("stopped");
      },
      async startServices() {
        calls.push("started");
      },
      async migrate() {
        calls.push("migrate");
        throw new Error("private secret failure");
      },
      async verifyHealth() {
        calls.push("health");
      },
      async database() {
        return ops("source");
      },
    };
  const output = join(root, "orchestrated.tar");
  await backupInstallation(dir, output, { runtime });
  expect(calls.indexOf("stopped")).toBeLessThan(calls.indexOf("started"));
  const verified = await verifyArchive(output, { temporaryRoot: root });
  await verified.cleanup();
  expect(
    JSON.parse(await readFile(join(dir, "operations/state.json"), "utf8"))
      .stage,
  ).toBe("idle");
  calls.length = 0;
  const before = await readFile(join(dir, "installation.json"), "utf8");
  await expect(
    upgradeInstallation(
      dir,
      `sha256:${"b".repeat(64)}`,
      join(root, "upgrade.tar"),
      { runtime },
    ),
  ).rejects.toMatchObject({ code: "MIGRATION_FAILED" });
  expect(calls).not.toContain("started");
  expect(
    JSON.parse(await readFile(join(dir, "operations/state.json"), "utf8")),
  ).toMatchObject({ stage: "failed", safe_error: "MIGRATION_FAILED" });
  expect(await readFile(join(dir, "installation.json"), "utf8")).toBe(before);
  const backup = await verifyArchive(join(root, "upgrade.tar"), {
    temporaryRoot: root,
  });
  await backup.cleanup();
}, 30000);
it("refuses existing installation directory without inspecting Docker or changing files", async () => {
  const { createInstallation } = await import(
    "../../scripts/operations/runtime.js"
  );
  const dir = join(root, "preexisting");
  await mkdir(dir);
  await writeFile(join(dir, "sentinel"), "untouched");
  await expect(
    createInstallation(dir, {
      image: `sha256:${"a".repeat(64)}`,
      publicUrl: "https://restore.example.test",
    }),
  ).rejects.toMatchObject({ code: "TARGET_EXISTS" });
  expect(await readFile(join(dir, "sentinel"), "utf8")).toBe("untouched");
});
it("refuses a genuinely missing ready image before publishing a backup or restarting writers", async () => {
  const { backupInstallation } = await import("../../scripts/operations.js"),
    { createInstallation } = await import(
      "../../scripts/operations/runtime.js"
    );
  const dir = join(root, "missing-image-install");
  await createInstallation(dir, {
    image: `sha256:${"a".repeat(64)}`,
    publicUrl: "https://missing.example.test",
    appOwned: false,
  });
  const path = join(dir, "operations/state.json"),
    initial = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...initial, stage: "idle" }));
  let startedAgain = false;
  const runtime = {
    async assertOwned() {},
    async runningServices() {
      return ["api", "worker"];
    },
    async stopWriters() {},
    async startServices() {
      startedAgain = true;
    },
    async migrate() {},
    async verifyHealth() {},
    async database() {
      return ops("source");
    },
  };
  const out = join(root, "never-published.tar");
  await expect(backupInstallation(dir, out, { runtime })).rejects.toMatchObject(
    { code: "FILE_MISSING" },
  );
  expect(startedAgain).toBe(false);
  await expect(readFile(out)).rejects.toMatchObject({ code: "ENOENT" });
  expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
    stage: "failed",
    safe_error: "FILE_MISSING",
  });
});
it("refuses symlink storage even when the symlink points to matching ready bytes", async () => {
  const { symlink } = await import("node:fs/promises");
  const dir = join(root, "unsafe-storage");
  await mkdir(join(dir, "ready"), { recursive: true });
  const actual = join(root, "unrelated-image");
  await writeFile(actual, imageBytes);
  await symlink(actual, join(dir, "ready/object"));
  const p = ops("source");
  try {
    await expect(p.verifyFiles(dir)).rejects.toMatchObject({
      code: "FILE_MISSING",
    });
  } finally {
    await p.close();
  }
  expect(await readFile(actual)).toEqual(imageBytes);
});
it("restores into a fresh owned target and keeps traffic verifying until explicit operator resume", async () => {
  const { restoreInstallation } = await import("../../scripts/operations.js");
  await admin.query("CREATE DATABASE fresh_operation");
  const sourceOps = ops("source"),
    expected = await sourceOps.migrations();
  await sourceOps.close();
  const directory = join(root, "fresh-restored-install");
  const seen: string[] = [];
  const runtimeFactory = () => ({
    async assertOwned() {
      seen.push("owned");
    },
    async runningServices() {
      return [];
    },
    async stopWriters() {
      seen.push("stop");
    },
    async startServices(services: string[]) {
      expect(
        JSON.parse(
          await readFile(join(directory, "operations/state.json"), "utf8"),
        ).stage,
      ).toBe("verifying");
      expect(services).toEqual(["api", "proxy"]);
      seen.push("bootstrap-start");
    },
    async migrate() {
      seen.push("migrate");
    },
    async verifyHealth() {
      throw new Error("Ready must not be probed while verifying");
    },
    async database() {
      return ops("fresh_operation");
    },
    async prepare() {
      seen.push("prepare");
    },
    async preflightImage() {
      return expected;
    },
  });
  const restored = await restoreInstallation(
    join(root, "backup.tar"),
    directory,
    {
      publicUrl: "https://fresh.example.test",
      runtimeFactory,
      appOwned: false,
    },
  );
  expect(restored.operation).toBe("restore");
  expect(seen).toEqual(["prepare", "owned", "migrate", "bootstrap-start"]);
  expect(await readFile(join(directory, "files/ready/object"))).toEqual(
    imageBytes,
  );
  expect(
    await sharp(
      await readFile(join(directory, "files/ready/object")),
    ).metadata(),
  ).toMatchObject({ format: "png", width: 2, height: 3 });
  const env = await readFile(join(directory, ".env"), "utf8");
  expect(env).not.toContain("SMTP_URL");
  expect(env).not.toContain("VAPID_PRIVATE_KEY");
  const state = JSON.parse(
    await readFile(join(directory, "operations/state.json"), "utf8"),
  );
  expect(state).toMatchObject({ kind: "restore", stage: "verifying" });
});
it("an aborted real dump process leaves no published archive and a failed durable gate", async () => {
  const { backupInstallation } = await import("../../scripts/operations.js"),
    { createInstallation } = await import(
      "../../scripts/operations/runtime.js"
    );
  const directory = join(root, "cancelled-install");
  await createInstallation(directory, {
    image: `sha256:${"a".repeat(64)}`,
    publicUrl: "https://abort.example.test",
    appOwned: false,
  });
  await mkdir(join(directory, "files/ready"), { recursive: true });
  await writeFile(join(directory, "files/ready/object"), imageBytes);
  const statePath = join(directory, "operations/state.json"),
    initial = JSON.parse(await readFile(statePath, "utf8"));
  await writeFile(statePath, JSON.stringify({ ...initial, stage: "idle" }));
  const abort = new AbortController();
  let restarted = false;
  const runtime = {
    async assertOwned() {},
    async runningServices() {
      return ["api", "worker"];
    },
    async stopWriters() {},
    async startServices() {
      restarted = true;
    },
    async migrate() {},
    async verifyHealth() {},
    async database() {
      return new PostgresOperations(
        url("source"),
        async (_tool, _args, options) => {
          setTimeout(() => abort.abort(), 100);
          return runPrivateCommand(
            process.execPath,
            [
              "-e",
              'process.stdout.write("PGDMP-private-partial");setTimeout(()=>{},10000)',
            ],
            options,
          );
        },
      );
    },
  };
  const output = join(root, "aborted.tar");
  await expect(
    backupInstallation(directory, output, { runtime, signal: abort.signal }),
  ).rejects.toMatchObject({ code: "COMMAND_FAILED" });
  await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
  expect(restarted).toBe(false);
  expect(JSON.parse(await readFile(statePath, "utf8")).stage).toBe("failed");
});
it.each(["SIGTERM", "SIGKILL"] as const)(
  "a real helper %s cannot publish a partial backup or leave its PostgreSQL operation lock held",
  async (signal) => {
    const { fork } = await import("node:child_process"),
      { once } = await import("node:events"),
      { createInstallation } = await import(
        "../../scripts/operations/runtime.js"
      );
    const directory = join(root, `helper-${signal.toLowerCase()}`);
    await createInstallation(directory, {
      image: `sha256:${"a".repeat(64)}`,
      publicUrl: "https://signal.example.test",
      appOwned: false,
    });
    await mkdir(join(directory, "files/ready"), { recursive: true });
    await writeFile(join(directory, "files/ready/object"), imageBytes);
    const statePath = join(directory, "operations/state.json"),
      initial = JSON.parse(await readFile(statePath, "utf8"));
    await writeFile(statePath, JSON.stringify({ ...initial, stage: "idle" }));
    const output = join(root, `${signal}.tar`),
      child = fork(
        new URL("../fixtures/operations-runtime.ts", import.meta.url),
        [],
        {
          execArgv: ["--import", "tsx"],
          stdio: ["ignore", "ignore", "ignore", "ipc"],
        },
      );
    let staging: string | undefined;
    const exit = once(child, "exit");
    try {
      const message = once(child, "message");
      child.send({ directory, output, url: url("source") });
      const [ready] = await message;
      staging = (ready as { stage: string }).stage;
      expect(staging.startsWith("/var/tmp/osc-snapshot-")).toBe(true);
      child.kill(signal);
      await exit;
      await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
      expect(JSON.parse(await readFile(statePath, "utf8")).stage).toBe(
        signal === "SIGTERM" ? "failed" : "snapshotting",
      );
      const p = ops("source");
      try {
        const lock = await p.lock();
        await lock.release();
      } finally {
        await p.close();
      }
      if (signal === "SIGTERM")
        await expect(
          readFile(join(staging, "database.dump")),
        ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exit;
      }
      if (staging) await rm(staging, { recursive: true, force: true });
    }
  },
  10000,
);
it("a live target with unusable API database pools cannot enable writers", async () => {
  const { upgradeInstallation } = await import("../../scripts/operations.js"),
    { createInstallation } = await import(
      "../../scripts/operations/runtime.js"
    );
  const directory = join(root, "broken-target-install");
  await createInstallation(directory, {
    image: `sha256:${"a".repeat(64)}`,
    publicUrl: "https://broken.example.test",
    appOwned: false,
  });
  await mkdir(join(directory, "files/ready"), { recursive: true });
  await writeFile(join(directory, "files/ready/object"), imageBytes);
  const path = join(directory, "operations/state.json"),
    initial = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...initial, stage: "idle" }));
  const effects = join(root, "unverified-effects"),
    starts: string[][] = [],
    stages: string[] = [];
  const runtime = {
    async assertOwned() {},
    async runningServices() {
      return ["api", "worker", "proxy"];
    },
    async stopWriters() {},
    async startServices(services: string[]) {
      starts.push(services);
      const stage = JSON.parse(await readFile(path, "utf8")).stage;
      stages.push(stage);
      if (services.includes("worker") && stage === "idle")
        await writeFile(effects, "unverified notification effect");
    },
    async migrate() {},
    async verifyHealth(_signal?: AbortSignal, mode = "ready") {
      if (mode === "live") return;
      throw new Error("Target API runtime database pools are unusable");
    },
    async database() {
      return ops("source");
    },
  };
  await expect(
    upgradeInstallation(
      directory,
      `sha256:${"b".repeat(64)}`,
      join(root, "broken-target-backup.tar"),
      { runtime },
    ),
  ).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
  await expect(readFile(effects)).rejects.toMatchObject({ code: "ENOENT" });
  expect(starts).toEqual([["api"]]);
  expect(stages).toEqual(["verifying"]);
  expect(JSON.parse(await readFile(path, "utf8")).stage).toBe("failed");
});
it.each([["api", "worker", "proxy"], ["worker"]])(
  "healthy target preflight remains gated and restores prior profile %j",
  async (...profile: string[]) => {
    const { upgradeInstallation } = await import("../../scripts/operations.js"),
      { createInstallation, readInstallation } = await import(
        "../../scripts/operations/runtime.js"
      );
    const directory = join(root, `healthy-target-${profile.join("-")}`);
    await createInstallation(directory, {
      image: `sha256:${"a".repeat(64)}`,
      publicUrl: "https://healthy.example.test",
      appOwned: false,
    });
    await mkdir(join(directory, "files/ready"), { recursive: true });
    await writeFile(join(directory, "files/ready/object"), imageBytes);
    const path = join(directory, "operations/state.json"),
      initial = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...initial, stage: "idle" }));
    const calls: {
        kind: string;
        stage: string;
        services?: string[];
        mode?: string;
      }[] = [],
      stage = async () => JSON.parse(await readFile(path, "utf8")).stage;
    const runtime = {
      async assertOwned() {},
      async runningServices() {
        return profile;
      },
      async stopWriters() {
        calls.push({ kind: "stop", stage: await stage() });
      },
      async startServices(services: string[]) {
        calls.push({ kind: "start", stage: await stage(), services });
      },
      async migrate() {},
      async verifyHealth(_signal?: AbortSignal, mode = "ready") {
        calls.push({ kind: "health", stage: await stage(), mode });
      },
      async database() {
        return ops("source");
      },
    };
    await upgradeInstallation(
      directory,
      `sha256:${"b".repeat(64)}`,
      join(root, `healthy-${profile.join("-")}.tar`),
      { runtime },
    );
    expect(calls[1]).toEqual({
      kind: "start",
      stage: "verifying",
      services: ["api"],
    });
    expect(calls[2]).toEqual({
      kind: "health",
      stage: "verifying",
      mode: "runtime",
    });
    const resumed = calls.findLast((c) => c.kind === "start")!;
    expect(resumed).toEqual({
      kind: "start",
      stage: "idle",
      services: profile,
    });
    if (!profile.includes("api"))
      expect(calls[3]).toEqual({ kind: "stop", stage: "verifying" });
    else
      expect(calls.at(-1)).toEqual({
        kind: "health",
        stage: "idle",
        mode: "ready",
      });
    expect((await readInstallation(directory)).installation.image).toBe(
      `sha256:${"b".repeat(64)}`,
    );
  },
);
