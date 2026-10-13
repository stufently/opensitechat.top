import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import {
  DockerRuntime,
  activateImage,
  createInstallation,
  ensurePortabilitySpool,
  ownedSpoolPath,
  privateFile,
  readInstallation,
  recordOwnedSpoolMount,
  writePrivacyEnv,
} from "../scripts/operations/runtime.js";

const owned: string[] = [];
const templateDirectory = fileURLToPath(
  new URL("../deploy/compose", import.meta.url),
);
const image = `opensitechat@sha256:${"ab".repeat(32)}`;

afterEach(async () => {
  while (owned.length > 0) {
    const dir = owned.pop();
    if (!dir?.startsWith("/var/tmp/portability-deploy-")) continue;
    await rm(dir, { recursive: true, force: true });
  }
});

async function workspace(): Promise<string> {
  const dir = await mkdtemp("/var/tmp/portability-deploy-");
  await mkdir(dir, { mode: 0o700 }).catch(() => undefined);
  owned.push(dir);
  return dir;
}

function commandRunner(
  command: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, ...options?.env },
      signal: options?.signal,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr || stdout || `${command} ${code}`));
    });
  });
}

test("appOwned false keeps the host uid and a private sibling spool", async () => {
  const parent = await workspace();
  const directory = join(parent, "install");
  const created = await createInstallation(directory, {
    image,
    publicUrl: "https://spool.example",
    project: "oscspool",
    appOwned: false,
    templateDirectory,
  });
  const info = await lstat(ownedSpoolPath(directory));
  expect(info.isSymbolicLink()).toBe(false);
  expect(info.isDirectory()).toBe(true);
  expect(info.mode & 0o777).toBe(0o700);
  expect(info.uid).toBe(process.getuid?.());
  if (process.getuid?.() !== 1000) expect(info.uid).not.toBe(1000);
  const env = await privateFile(join(directory, ".env"));
  expect(env).toContain(
    `OSC_PORTABILITY_SPOOL_MOUNT=${ownedSpoolPath(directory)}`,
  );
  const read = await readInstallation(directory);
  expect(read.installation.installation_id).toBe(created.installation_id);
  expect(read.env.OSC_PORTABILITY_SPOOL_MOUNT).toBe(ownedSpoolPath(directory));
});

test("an old installation without the spool env still reads, and a foreign mount does not", async () => {
  const parent = await workspace();
  const directory = join(parent, "legacy");
  await createInstallation(directory, {
    image,
    publicUrl: "https://legacy.example",
    project: "osclegacy",
    appOwned: false,
    templateDirectory,
  });
  const envPath = join(directory, ".env");
  const raw = await privateFile(envPath);
  await writeFile(
    envPath,
    raw
      .split("\n")
      .filter((line) => !line.startsWith("OSC_PORTABILITY_SPOOL_MOUNT="))
      .join("\n"),
    { mode: 0o600 },
  );
  await rm(ownedSpoolPath(directory), { recursive: true, force: true });
  const legacy = await readInstallation(directory);
  expect(legacy.env.OSC_PORTABILITY_SPOOL_MOUNT).toBeUndefined();
  if (process.getuid?.() === 0) {
    const createdPath = await ensurePortabilitySpool(directory);
    expect((await lstat(createdPath)).uid).toBe(1000);
    await rm(createdPath, { recursive: true, force: true });
  } else {
    await expect(ensurePortabilitySpool(directory)).rejects.toMatchObject({
      code: "UNRECOGNIZED_INSTALLATION",
    });
  }
  await mkdir(ownedSpoolPath(directory), { mode: 0o700 });
  await recordOwnedSpoolMount(directory);
  expect(
    (await readInstallation(directory)).env.OSC_PORTABILITY_SPOOL_MOUNT,
  ).toBe(ownedSpoolPath(directory));
  const foreign = raw.replace(
    `OSC_PORTABILITY_SPOOL_MOUNT=${ownedSpoolPath(directory)}`,
    "OSC_PORTABILITY_SPOOL_MOUNT=/var/tmp/foreign-portability-spool",
  );
  await writeFile(envPath, foreign, { mode: 0o600 });
  await expect(readInstallation(directory)).rejects.toMatchObject({
    code: "UNRECOGNIZED_INSTALLATION",
  });
  await rm(ownedSpoolPath(directory), { recursive: true, force: true });
  await symlink("/tmp", ownedSpoolPath(directory));
  await writeFile(envPath, raw, { mode: 0o600 });
  await expect(readInstallation(directory)).rejects.toMatchObject({
    code: "UNRECOGNIZED_INSTALLATION",
  });
  expect((await lstat(ownedSpoolPath(directory))).isSymbolicLink()).toBe(true);
});

test("compose config binds one private spool into api, worker, and privacy", async () => {
  const parent = await workspace();
  const directory = join(parent, "compose");
  const created = await createInstallation(directory, {
    image,
    publicUrl: "https://compose.example",
    project: "osccompose",
    appOwned: false,
    templateDirectory,
  });
  const runtime = new DockerRuntime(
    directory,
    created,
    {},
    commandRunner as never,
  );
  const rendered = JSON.parse(await runtime.deploymentConfig()) as {
    services: Record<
      string,
      {
        environment?: Record<string, string> | string[];
        volumes?: { type?: string; source?: string; target?: string }[];
      }
    >;
    volumes?: Record<string, { labels?: Record<string, string> }>;
  };
  const source = ownedSpoolPath(directory);
  for (const name of ["api", "worker", "privacy"]) {
    const service = rendered.services[name];
    expect(service, name).toBeTruthy();
    const environment = service?.environment;
    const spoolEnv = Array.isArray(environment)
      ? environment.find((item) => item.startsWith("PORTABILITY_SPOOL_PATH="))
      : environment?.PORTABILITY_SPOOL_PATH;
    expect(spoolEnv).toContain("/app/.data/portability-spool");
    expect(service?.volumes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "bind",
          source,
          target: "/app/.data/portability-spool",
        }),
      ]),
    );
  }
  // Exercise the manual Compose template's named-volume fallback directly.
  // The installer runtime keeps its recorded bind mount even if the host env differs.
  const named = JSON.parse(
    await commandRunner(
      "docker",
      [
        "compose",
        "--project-directory",
        directory,
        "--env-file",
        join(directory, ".env"),
        "--project-name",
        created.project,
        "--file",
        join(directory, "compose.yaml"),
        "--profile",
        "privacy",
        "config",
        "--format",
        "json",
      ],
      {
        env: {
          OSC_PORTABILITY_SPOOL_MOUNT: "",
          OSC_INSTALLATION_ID: created.installation_id,
        },
      },
    ),
  ) as typeof rendered;
  for (const name of ["api", "worker", "privacy"]) {
    expect(named.services[name]?.volumes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "volume",
          source: "portability_spool",
          target: "/app/.data/portability-spool",
        }),
      ]),
    );
  }
  expect(
    named.volumes?.portability_spool?.labels?.["io.opensitechat.installation"],
  ).toBe(created.installation_id);
});

test("assertOwned requires the installation spool mount before stop", async () => {
  const parent = await workspace();
  const directory = join(parent, "owned");
  const created = await createInstallation(directory, {
    image,
    publicUrl: "https://owned.example",
    project: "oscowned",
    appOwned: false,
    templateDirectory,
  });
  const source = ownedSpoolPath(directory);
  const mounts = (includeSpool: boolean) =>
    [
      ["files", "/app/.data/files"],
      ["operations", "/app/.data/operations"],
      ["cli", "/app/.data/cli"],
      ...(includeSpool
        ? [["portability-spool", "/app/.data/portability-spool"]]
        : []),
    ].map(([folder, destination]) => ({
      Type: "bind",
      Source: join(directory, folder!),
      Destination: destination,
    }));
  const scripted = (includeSpool: boolean) => {
    return async (_command: string, args: string[]) => {
      if (args[0] === "ps") return "container1\n";
      if (args.includes("{{json .Config.Labels}}"))
        return JSON.stringify({
          "io.opensitechat.installation": created.installation_id,
        });
      if (String(args[2] ?? "").includes("com.docker.compose.service"))
        return "api\n";
      if (String(args[2] ?? "").includes(".Mounts"))
        return JSON.stringify(mounts(includeSpool));
      if (args[0] === "volume" || args[0] === "network") return "\n";
      throw new Error(`unexpected docker ${args.join(" ")}`);
    };
  };
  const accepted = new DockerRuntime(
    directory,
    created,
    {},
    scripted(true) as never,
  );
  await accepted.assertOwned();
  const rejected = new DockerRuntime(
    directory,
    created,
    {},
    scripted(false) as never,
  );
  await expect(rejected.assertOwned()).rejects.toMatchObject({
    code: "UNRECOGNIZED_INSTALLATION",
  });
  expect(source.startsWith(directory)).toBe(true);
});

// Task13 installer compose, embedded so the copied test does not read a private fixture path.
const TASK13_COMPOSE = `name: opensitechat
x-app: &app
  image: \${OSC_APP_IMAGE:-opensitechat:local}
  build: ../..
  labels: {io.opensitechat.installation: '\${OSC_INSTALLATION_ID:-manual}'}
  restart: unless-stopped
  env_file: .env
  environment:
    DATABASE_URL: postgresql://osc_tenant:\${TENANT_DB_PASSWORD:?}@postgres:5432/opensitechat
    AUTH_DATABASE_URL: postgresql://osc_auth:\${AUTH_DB_PASSWORD:?}@postgres:5432/opensitechat
    JOB_DATABASE_URL: postgresql://osc_job:\${JOB_DB_PASSWORD:?}@postgres:5432/opensitechat
    REALTIME_DATABASE_URL: postgresql://osc_realtime:\${REALTIME_DB_PASSWORD:?}@postgres:5432/opensitechat
    STORAGE_PATH: /app/.data/files
    TMPDIR: /var/tmp
    OPERATIONS_STATE_PATH: \${OPERATIONS_STATE_PATH:-}
  volumes:
    - '\${OSC_FILES_MOUNT:-files}:/app/.data/files'
    - '\${OSC_OPERATIONS_MOUNT:-operations}:/app/.data/operations'
    - '\${OSC_CLI_MOUNT:-cli_profiles}:/app/.data/cli'
services:
  postgres:
    image: pgvector/pgvector:pg17@sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d
    restart: unless-stopped
    labels: {io.opensitechat.installation: '\${OSC_INSTALLATION_ID:-manual}'}
    environment: {POSTGRES_DB: opensitechat, POSTGRES_PASSWORD: '\${POSTGRES_PASSWORD:?}'}
    volumes: [database:/var/lib/postgresql/data]
    healthcheck: {test: ['CMD-SHELL', 'pg_isready -U postgres -d opensitechat'], interval: 5s, timeout: 3s, retries: 20}
  migrate:
    <<: *app
    command: [node, dist/migrate.mjs]
    restart: 'no'
    environment:
      MIGRATION_DATABASE_URL: postgresql://postgres:\${POSTGRES_PASSWORD:?}@postgres:5432/opensitechat
      DATABASE_URL: postgresql://osc_tenant:\${TENANT_DB_PASSWORD:?}@postgres:5432/opensitechat
      AUTH_DATABASE_URL: postgresql://osc_auth:\${AUTH_DB_PASSWORD:?}@postgres:5432/opensitechat
      JOB_DATABASE_URL: postgresql://osc_job:\${JOB_DB_PASSWORD:?}@postgres:5432/opensitechat
      REALTIME_DATABASE_URL: postgresql://osc_realtime:\${REALTIME_DB_PASSWORD:?}@postgres:5432/opensitechat
    depends_on: {postgres: {condition: service_healthy}}
  api:
    <<: *app
    command: [node, dist/api.mjs]
    depends_on: {migrate: {condition: service_completed_successfully}}
    healthcheck: {test: ['CMD', 'node', '-e', 'fetch("http://localhost:4000/health/live").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'], interval: 15s, timeout: 5s, retries: 3}
  worker:
    <<: *app
    command: [node, dist/worker.mjs]
    depends_on: {migrate: {condition: service_completed_successfully}}
  proxy:
    image: caddy:2.11.4-alpine@sha256:5f5c8640aae01df9654968d946d8f1a56c497f1dd5c5cda4cf95ab7c14d58648
    labels: {io.opensitechat.installation: '\${OSC_INSTALLATION_ID:-manual}'}
    restart: unless-stopped
    env_file: .env
    ports: ['\${HTTP_PORT:-80}:80', '\${HTTPS_PORT:-443}:443']
    volumes: ['./Caddyfile:/etc/caddy/Caddyfile:ro', 'caddy_data:/data', 'caddy_config:/config']
    depends_on: {api: {condition: service_healthy}}
volumes:
  files: {labels: {io.opensitechat.installation: '\${OSC_INSTALLATION_ID:-manual}'}}
  operations: {labels: {io.opensitechat.installation: '\${OSC_INSTALLATION_ID:-manual}'}}
  cli_profiles: {labels: {io.opensitechat.installation: '\${OSC_INSTALLATION_ID:-manual}'}}
  database: {labels: {io.opensitechat.installation: '\${OSC_INSTALLATION_ID:-manual}'}}
  caddy_data: {labels: {io.opensitechat.installation: '\${OSC_INSTALLATION_ID:-manual}'}}
  caddy_config: {labels: {io.opensitechat.installation: '\${OSC_INSTALLATION_ID:-manual}'}}
networks:
  default: {labels: {io.opensitechat.installation: '\${OSC_INSTALLATION_ID:-manual}'}}`;
const CUSTOMER_COMPOSE_MARKER =
  "# osc-customer-settings: keep-legacy-compose\n";
const CONTAINER_SPOOL = "/app/.data/portability-spool";

function legacyComposeBytes(): string {
  return `${TASK13_COMPOSE.replace(
    "    STORAGE_PATH: /app/.data/files",
    "    STORAGE_PATH: /app/.data/files\n    OSC_TEST_CUSTOM_SETTING: legacy-customer",
  )}\n${CUSTOMER_COMPOSE_MARKER}`;
}

async function prepareLegacyInstall(slug: string, removeSpool: boolean) {
  const parent = await workspace();
  const directory = join(parent, slug);
  await createInstallation(directory, {
    image,
    publicUrl: `https://${slug}.example`,
    project: `osc${slug}`.slice(0, 20),
    appOwned: false,
    templateDirectory,
  });
  const composeBytes = legacyComposeBytes();
  await writeFile(join(directory, "compose.yaml"), composeBytes);
  const envPath = join(directory, ".env");
  const raw = await privateFile(envPath);
  await writeFile(
    envPath,
    raw
      .split("\n")
      .filter((line) => !line.startsWith("OSC_PORTABILITY_SPOOL_MOUNT="))
      .join("\n"),
    { mode: 0o600 },
  );
  if (removeSpool)
    await rm(ownedSpoolPath(directory), { recursive: true, force: true });
  const read = await readInstallation(directory);
  return { directory, composeBytes, read };
}

function originalBindMounts(directory: string, spoolSource?: string) {
  const mounts: { Type: string; Source: string; Destination: string }[] = [
    ["files", "/app/.data/files"],
    ["operations", "/app/.data/operations"],
    ["cli", "/app/.data/cli"],
  ].map(([folder, destination]) => ({
    Type: "bind",
    Source: join(directory, folder!),
    Destination: destination!,
  }));
  if (spoolSource)
    mounts.push({
      Type: "bind",
      Source: spoolSource,
      Destination: CONTAINER_SPOOL,
    });
  return mounts;
}

function scriptedOwnership(input: {
  installationId: string;
  mounts: { Type: string; Source: string; Destination: string }[];
  seen: { labels: boolean; mounts: boolean };
}) {
  return async (_command: string, args: string[]) => {
    if (args[0] === "ps") return "container1\n";
    if (args.includes("{{json .Config.Labels}}")) {
      input.seen.labels = true;
      return JSON.stringify({
        "io.opensitechat.installation": input.installationId,
      });
    }
    if (String(args[2] ?? "").includes("com.docker.compose.service"))
      return "api\n";
    if (String(args[2] ?? "").includes(".Mounts")) {
      input.seen.mounts = true;
      return JSON.stringify(input.mounts);
    }
    if (args[0] === "volume" || args[0] === "network") return "\n";
    throw new Error(`unexpected docker ${args.join(" ")}`);
  };
}

test("assertOwned accepts a legacy install whose spool was never mounted", async () => {
  const { directory, read } = await prepareLegacyInstall("legacyspool", true);
  const seen = { labels: false, mounts: false };
  const runtime = new DockerRuntime(
    directory,
    read.installation,
    read.env,
    scriptedOwnership({
      installationId: read.installation.installation_id,
      mounts: originalBindMounts(directory),
      seen,
    }) as never,
  );
  await runtime.assertOwned();
  expect(seen.labels).toBe(true);
  expect(seen.mounts).toBe(true);
  await expect(lstat(ownedSpoolPath(directory))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("assertOwned still refuses a legacy foreign spool or mismatched label", async () => {
  const foreign = await prepareLegacyInstall("legacyforeign", false);
  const foreignSeen = { labels: false, mounts: false };
  const foreignRuntime = new DockerRuntime(
    foreign.directory,
    foreign.read.installation,
    foreign.read.env,
    scriptedOwnership({
      installationId: foreign.read.installation.installation_id,
      mounts: originalBindMounts(
        foreign.directory,
        "/var/tmp/foreign-portability-spool",
      ),
      seen: foreignSeen,
    }) as never,
  );
  await expect(foreignRuntime.assertOwned()).rejects.toMatchObject({
    code: "UNRECOGNIZED_INSTALLATION",
  });
  expect(foreignSeen.mounts).toBe(true);

  const mismatched = await prepareLegacyInstall("legacylabel", true);
  const labelSeen = { labels: false, mounts: false };
  const mismatchedRuntime = new DockerRuntime(
    mismatched.directory,
    mismatched.read.installation,
    mismatched.read.env,
    scriptedOwnership({
      installationId: "foreign-installation",
      mounts: originalBindMounts(mismatched.directory),
      seen: labelSeen,
    }) as never,
  );
  await expect(mismatchedRuntime.assertOwned()).rejects.toMatchObject({
    code: "UNRECOGNIZED_INSTALLATION",
  });
  expect(labelSeen.labels).toBe(true);
  await expect(
    lstat(ownedSpoolPath(mismatched.directory)),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

test("activateImage adds private spool binds and a uid 1000 privacy oneoff without rewriting legacy compose", async () => {
  const { directory, composeBytes, read } = await prepareLegacyInstall(
    "legacyimage",
    false,
  );
  const spool = ownedSpoolPath(directory);
  expect((await lstat(spool)).isDirectory()).toBe(true);
  // Upgrade executes migrate(image) before activateImage writes the new env.
  const beforeActivation = new DockerRuntime(
    directory,
    read.installation,
    read.env,
    commandRunner as never,
  );
  const initialDefinition = JSON.parse(
    await beforeActivation.deploymentConfig(),
  ) as {
    services?: Record<
      string,
      { volumes?: { type?: string; source?: string; target?: string }[] }
    >;
  };
  for (const name of ["api", "worker", "migrate", "privacy"]) {
    expect(initialDefinition.services?.[name]?.volumes, name).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "bind",
          source: spool,
          target: CONTAINER_SPOOL,
        }),
      ]),
    );
  }
  const activated = `opensitechat@sha256:${"cd".repeat(32)}`;
  await activateImage(directory, read.installation, activated);
  expect(await readFile(join(directory, "compose.yaml"), "utf8")).toBe(
    composeBytes,
  );
  const fresh = await readInstallation(directory);
  expect(fresh.installation.image).toBe(activated);
  expect(fresh.env.OSC_PORTABILITY_SPOOL_MOUNT).toBe(spool);
  expect(fresh.env.OSC_APP_IMAGE).toBe(activated);
  const runtime = new DockerRuntime(
    directory,
    fresh.installation,
    fresh.env,
    commandRunner as never,
  );
  const rendered = JSON.parse(await runtime.deploymentConfig()) as {
    services?: Record<
      string,
      {
        image?: string;
        user?: string;
        restart?: string;
        environment?: Record<string, string>;
        volumes?: { type?: string; source?: string; target?: string }[];
      }
    >;
  };
  const spoolBind = {
    type: "bind",
    source: spool,
    target: CONTAINER_SPOOL,
  };
  const view = (name: string) => {
    const service = rendered.services?.[name];
    const spoolVolumes = (service?.volumes ?? [])
      .filter((volume) => volume?.target === CONTAINER_SPOOL)
      .map((volume) => ({
        type: volume.type,
        source: volume.source,
        target: volume.target,
      }));
    return {
      image: service?.image,
      user: service?.user,
      restart: service?.restart,
      spoolVolumes,
    };
  };
  const api = view("api");
  const worker = view("worker");
  const privacy = view("privacy");
  expect(api.image).toBe(activated);
  expect(api.spoolVolumes).toEqual([spoolBind]);
  expect(worker.image).toBe(activated);
  expect(worker.spoolVolumes).toEqual([spoolBind]);
  expect(rendered.services?.api?.environment?.OSC_TEST_CUSTOM_SETTING).toBe(
    "legacy-customer",
  );
  expect(rendered.services?.worker?.environment?.OSC_TEST_CUSTOM_SETTING).toBe(
    "legacy-customer",
  );
  expect(privacy).toEqual({
    image: activated,
    user: "1000:1000",
    restart: "no",
    spoolVolumes: [spoolBind],
  });
});

test("a comment about portability does not turn a genuine legacy install into a new installation", async () => {
  const { directory, read, composeBytes } = await prepareLegacyInstall(
    "legacycomment",
    true,
  );
  await writeFile(
    join(directory, "compose.yaml"),
    `${composeBytes}# Future operator note: portability-spool\n`,
  );
  const runtime = new DockerRuntime(
    directory,
    read.installation,
    read.env,
    scriptedOwnership({
      installationId: read.installation.installation_id,
      mounts: originalBindMounts(directory),
      seen: { labels: false, mounts: false },
    }) as never,
  );
  await runtime.assertOwned();
  await expect(lstat(ownedSpoolPath(directory))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("legacy activation mounts configured independent journals into every database writer and privacy oneoff", async () => {
  const { directory, read } = await prepareLegacyInstall(
    "legacyjournal",
    false,
  );
  const journal = join(dirname(directory), "journal");
  const mirror = join(dirname(directory), "mirror");
  await mkdir(journal, { mode: 0o700 });
  await mkdir(mirror, { mode: 0o700 });
  await writePrivacyEnv(directory, {
    hostJournal: journal,
    hostMirror: mirror,
    originId: read.env.RUNTIME_ORIGIN_ID ?? randomUUID(),
    ledgerId: randomUUID(),
    requiredFrom: new Date().toISOString(),
  });
  await activateImage(directory, read.installation, image);
  const fresh = await readInstallation(directory);
  const runtime = new DockerRuntime(
    directory,
    fresh.installation,
    fresh.env,
    commandRunner as never,
  );
  const rendered = JSON.parse(await runtime.deploymentConfig()) as {
    services?: Record<
      string,
      {
        volumes?: { type?: string; source?: string; target?: string }[];
        environment?: Record<string, string>;
      }
    >;
  };
  for (const name of ["api", "worker", "migrate", "privacy"]) {
    const service = rendered.services?.[name];
    const journalMounts = (service?.volumes ?? [])
      .filter((volume) => volume.target?.startsWith("/var/lib/opensitechat/"))
      .map((volume) => ({
        type: volume.type,
        source: volume.source,
        target: volume.target,
      }));
    expect(journalMounts, name).toEqual(
      expect.arrayContaining([
        {
          type: "bind",
          source: journal,
          target: "/var/lib/opensitechat/privacy-journal",
        },
        {
          type: "bind",
          source: mirror,
          target: "/var/lib/opensitechat/privacy-journal-mirror",
        },
      ]),
    );
    expect(service?.environment?.TMPDIR, name).toBe("/var/tmp");
    expect(service?.environment?.PORTABILITY_SPOOL_PATH, name).toBe(
      "/app/.data/portability-spool",
    );
  }
});

test("ownership uses newly configured journal pins on an existing runtime", async () => {
  const { directory, read } = await prepareLegacyInstall("freshjournal", false);
  const runtime = new DockerRuntime(
    directory,
    read.installation,
    read.env,
    scriptedOwnership({
      installationId: read.installation.installation_id,
      mounts: originalBindMounts(directory, ownedSpoolPath(directory)),
      seen: { labels: false, mounts: false },
    }) as never,
  );
  const journal = join(dirname(directory), "fresh-journal");
  const mirror = join(dirname(directory), "fresh-mirror");
  await mkdir(journal, { mode: 0o700 });
  await mkdir(mirror, { mode: 0o700 });
  await writePrivacyEnv(directory, {
    hostJournal: journal,
    hostMirror: mirror,
    originId: read.env.RUNTIME_ORIGIN_ID ?? randomUUID(),
    ledgerId: randomUUID(),
    requiredFrom: new Date().toISOString(),
  });
  await expect(runtime.assertOwned()).rejects.toMatchObject({
    code: "UNRECOGNIZED_INSTALLATION",
  });
  const corrected = new DockerRuntime(
    directory,
    read.installation,
    read.env,
    scriptedOwnership({
      installationId: read.installation.installation_id,
      mounts: [
        ...originalBindMounts(directory, ownedSpoolPath(directory)),
        {
          Type: "bind",
          Source: journal,
          Destination: "/var/lib/opensitechat/privacy-journal",
        },
        {
          Type: "bind",
          Source: mirror,
          Destination: "/var/lib/opensitechat/privacy-journal-mirror",
        },
      ],
      seen: { labels: false, mounts: false },
    }) as never,
  );
  await corrected.assertOwned();
});
