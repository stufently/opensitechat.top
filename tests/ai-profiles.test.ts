import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  writeFile,
  symlink,
  rm,
  chmod,
} from "node:fs/promises";
import { join } from "node:path";
import { createCLIProviders } from "../packages/adapters/src/ai/profiles.js";
import { loadConfig } from "../packages/contracts/src/config.js";
import { testConfig } from "../packages/test-support/src/config.js";

test("SaaS profiles are explicitly bound to one workspace and never enable the shared profile", async () => {
  const directory = await mkdtemp("/var/tmp/osc-own-profile-registry-");
  const workspaceId = randomUUID(),
    foreign = randomUUID();
  const profile = {
    workspaceId,
    kind: "codex" as const,
    binary: "/usr/bin/false",
    authFile: join(directory, "auth.json"),
  };
  try {
    await writeFile(profile.authFile, "{}", { mode: 0o600 });
    const providers = createCLIProviders({
      ...testConfig(),
      mode: "saas",
      saasCLIProfiles: [profile],
      cliProfiles: [{ ...profile, kind: "grok" }],
    });
    expect(providers.has(`${workspaceId}:codex`)).toBe(true);
    expect(providers.has(`${foreign}:codex`)).toBe(false);
    expect(providers.has("codex")).toBe(false);
    expect(providers.has("grok")).toBe(false);
    expect(
      createCLIProviders({
        ...testConfig(),
        mode: "saas",
        cliProfiles: [profile],
      }).size,
    ).toBe(0);
    expect(providers.get(`${workspaceId}:codex`)!.metadata!()).toMatchObject({
      accounting: "unpriced_cli_calls",
      embeddings: false,
      usageLookup: false,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("two SaaS workspaces cannot bind the same authentication directory through an alias", async () => {
  const directory = await mkdtemp("/var/tmp/osc-own-profile-alias-");
  try {
    const actual = join(directory, "actual"),
      alias = join(directory, "alias");
    await mkdir(actual, { mode: 0o700 });
    await symlink(actual, alias);
    await writeFile(join(actual, "auth.json"), "{}", { mode: 0o600 });
    const p = { kind: "codex" as const, binary: "/usr/bin/false" };
    expect(() =>
      createCLIProviders({
        ...testConfig(),
        mode: "saas",
        saasCLIProfiles: [
          {
            ...p,
            workspaceId: randomUUID(),
            authFile: join(actual, "auth.json"),
          },
          {
            ...p,
            workspaceId: randomUUID(),
            authFile: join(alias, "auth.json"),
          },
        ],
      }),
    ).toThrow("INVALID_CLI_PROFILE_CONFIGURATION");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("server SaaS profile configuration is private, bounded and never reads a symlink", async () => {
  const directory = await mkdtemp("/var/tmp/osc-own-profile-config-");
  const c = testConfig(),
    path = join(directory, "profiles.json");
  const env = {
    APP_MODE: "saas",
    PUBLIC_URL: c.publicUrl,
    DATABASE_URL: c.tenantUrl,
    AUTH_DATABASE_URL: c.authUrl,
    JOB_DATABASE_URL: c.jobUrl,
    REALTIME_DATABASE_URL: c.realtimeUrl,
    AUTH_SECRET: c.authSecret,
    CREDENTIAL_MASTER_KEY: c.masterKey,
    SESSION_HASH_KEY: c.hashingKey,
    SETUP_TOKEN: c.setupToken,
    CLI_SAAS_PROFILES_FILE: path,
  };
  try {
    const profiles = [
      {
        workspaceId: randomUUID(),
        kind: "grok",
        binary: "/usr/bin/false",
        authFile: join(directory, "app-profile", "auth.json"),
      },
    ];
    await writeFile(path, JSON.stringify(profiles), { mode: 0o600 });
    expect(loadConfig(env).saasCLIProfiles).toEqual(profiles);
    await chmod(path, 0o644);
    expect(() => loadConfig(env)).toThrow("INVALID_CLI_PROFILE_CONFIGURATION");
    await chmod(path, 0o600);
    const alias = join(directory, "profiles-alias.json");
    await symlink(path, alias);
    expect(() => loadConfig({ ...env, CLI_SAAS_PROFILES_FILE: alias })).toThrow(
      "INVALID_CLI_PROFILE_CONFIGURATION",
    );
    await writeFile(path, " ".repeat(262145));
    expect(() => loadConfig(env)).toThrow("INVALID_CLI_PROFILE_CONFIGURATION");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
