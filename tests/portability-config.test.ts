import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, rm, symlink, chmod } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";
import {
  loadConfig,
  resolvePortabilitySpoolPath,
} from "../packages/contracts/src/config.js";

const owned: string[] = [];

afterEach(async () => {
  while (owned.length > 0) {
    const dir = owned.pop();
    if (!dir?.startsWith("/var/tmp/portability-config-")) continue;
    await rm(dir, { recursive: true, force: true });
  }
});

async function workspace(): Promise<string> {
  const dir = await mkdtemp("/var/tmp/portability-config-");
  await chmod(dir, 0o700);
  owned.push(dir);
  return dir;
}

function env(
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return {
    PUBLIC_URL: "http://localhost:4000",
    DATABASE_URL:
      "postgresql://osc_tenant:tenant-test-password@127.0.0.1:55437/opensitechat_test",
    AUTH_DATABASE_URL:
      "postgresql://osc_auth:auth-test-password@127.0.0.1:55437/opensitechat_test",
    JOB_DATABASE_URL:
      "postgresql://osc_job:job-test-password@127.0.0.1:55437/opensitechat_test",
    REALTIME_DATABASE_URL:
      "postgresql://osc_realtime:realtime-test-password@127.0.0.1:55437/opensitechat_test",
    AUTH_SECRET: "test-auth-secret-do-not-use-in-production-1234",
    CREDENTIAL_MASTER_KEY: "a".repeat(64),
    SESSION_HASH_KEY: "test-hashing-secret-do-not-use-production-1234",
    SETUP_TOKEN: "test-setup-token-do-not-use-production-1234",
    ...extra,
  };
}

test("loadConfig defaults to the private app spool and creates only .data", async () => {
  const base = await workspace();
  const previous = process.cwd();
  try {
    process.chdir(base);
    const config = loadConfig(env());
    expect(config.portability?.spoolPath).toBe(
      resolve(base, ".data/portability-spool"),
    );
    expect(config.storagePath).toBe(".data/files");
    const parent = await lstat(join(base, ".data"));
    expect(parent.isSymbolicLink()).toBe(false);
    expect(parent.isDirectory()).toBe(true);
    expect(parent.mode & 0o777).toBe(0o700);
    await expect(
      lstat(join(base, ".data/portability-spool")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    process.chdir(previous);
  }
});

test("sibling .data/files and .data/portability-spool stay disjoint, including with S3", async () => {
  const base = await workspace();
  const spoolPath = resolvePortabilitySpoolPath({
    storagePath: ".data/files",
    baseDir: base,
  });
  expect(spoolPath).toBe(resolve(base, ".data/portability-spool"));
  const loaded = loadConfig(
    env({
      STORAGE_PATH: join(base, ".data/files"),
      PORTABILITY_SPOOL_PATH: spoolPath,
      S3_BUCKET: "portability-bucket",
    }),
  );
  expect(loaded.storageS3?.bucket).toBe("portability-bucket");
  expect(loaded.portability?.spoolPath).toBe(spoolPath);
});

test("empty, relative, /tmp, overlap, and a world-readable parent fail closed", async () => {
  const base = await workspace();
  const files = join(base, "files");
  const journal = join(base, "journal");
  const mirror = join(base, "mirror");
  const origin = randomUUID();
  const ledger = randomUUID();
  const privacy = {
    PRIVACY_JOURNAL_PATH: journal,
    PRIVACY_JOURNAL_MIRROR_PATH: mirror,
    PRIVACY_ORIGIN_ID: origin,
    PRIVACY_LEDGER_ID: ledger,
    PRIVACY_REQUIRED_FROM: "2020-01-01T00:00:00.000Z",
    STORAGE_PATH: files,
  };
  expect(() => loadConfig(env({ PORTABILITY_SPOOL_PATH: "" }))).toThrow(
    "INVALID_PORTABILITY_CONFIGURATION",
  );
  expect(() =>
    loadConfig(env({ PORTABILITY_SPOOL_PATH: "relative/spool" })),
  ).toThrow("INVALID_PORTABILITY_CONFIGURATION");
  expect(() =>
    loadConfig(env({ PORTABILITY_SPOOL_PATH: "/tmp/portability-spool" })),
  ).toThrow("INVALID_PORTABILITY_CONFIGURATION");
  expect(() =>
    resolvePortabilitySpoolPath({
      spoolPath: "/tmp/../tmp/portability-spool",
      storagePath: files,
    }),
  ).toThrow("INVALID_PORTABILITY_CONFIGURATION");
  for (const spoolPath of [
    files,
    join(files, "nested"),
    base,
    join(journal, "nested"),
    mirror,
  ]) {
    expect(() =>
      loadConfig(env({ ...privacy, PORTABILITY_SPOOL_PATH: spoolPath })),
    ).toThrow("INVALID_PORTABILITY_CONFIGURATION");
  }
  expect(() =>
    resolvePortabilitySpoolPath({
      storagePath: ".data",
      baseDir: base,
    }),
  ).toThrow("INVALID_PORTABILITY_CONFIGURATION");
  const wide = join(base, "wide");
  await mkdir(wide, { mode: 0o700 });
  await chmod(wide, 0o755);
  expect(() =>
    loadConfig(
      env({
        STORAGE_PATH: files,
        PORTABILITY_SPOOL_PATH: join(wide, "portability-spool"),
      }),
    ),
  ).toThrow("INVALID_PORTABILITY_CONFIGURATION");
  expect((await lstat(wide)).mode & 0o777).toBe(0o755);
  const missingParent = join(base, "missing-parent", "portability-spool");
  expect(() =>
    loadConfig(
      env({
        STORAGE_PATH: files,
        PORTABILITY_SPOOL_PATH: missingParent,
      }),
    ),
  ).toThrow("INVALID_PORTABILITY_CONFIGURATION");
  await expect(lstat(join(base, "missing-parent"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("a symlink parent is rejected and left in place", async () => {
  const base = await workspace();
  const realParent = join(base, "real-parent");
  const linkParent = join(base, "link-parent");
  await mkdir(realParent, { mode: 0o700 });
  await symlink(realParent, linkParent);
  expect(() =>
    loadConfig(
      env({
        STORAGE_PATH: join(base, "files"),
        PORTABILITY_SPOOL_PATH: join(linkParent, "portability-spool"),
      }),
    ),
  ).toThrow("INVALID_PORTABILITY_CONFIGURATION");
  expect((await lstat(linkParent)).isSymbolicLink()).toBe(true);
  expect(await lstat(realParent)).toMatchObject({ mode: expect.any(Number) });
  expect((await lstat(realParent)).mode & 0o777).toBe(0o700);
});
