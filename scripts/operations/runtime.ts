import { spawn } from "node:child_process";
import {
  mkdir,
  open,
  lstat,
  readdir,
  writeFile,
  copyFile,
  chown,
  chmod,
  rename,
  rm,
} from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve, isAbsolute, relative, sep } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import {
  OperationError,
  immutableImage,
  syncDirectory,
  validateSecrets,
} from "./archive.js";
import { PostgresOperations, runPrivateCommand } from "./postgres.js";
import {
  readOperationsState,
  writeOperationsState,
  type OperationsState,
} from "../../packages/contracts/src/operations.js";
export type Installation = {
  schema_version: 1;
  installation_id: string;
  project: string;
  image: string;
  public_url: string;
  storage: "local";
  created_at: string;
};
export type RuntimePort = {
  assertOwned(): Promise<void>;
  runningServices(): Promise<string[]>;
  stopWriters(signal?: AbortSignal): Promise<void>;
  startServices(
    services: string[],
    image: string,
    signal?: AbortSignal,
  ): Promise<void>;
  migrate(image: string, signal?: AbortSignal): Promise<void>;
  verifyHealth(signal?: AbortSignal, mode?: "ready" | "runtime"): Promise<void>;
  database(): Promise<PostgresOperations>;
};
export type FreshRuntimePort = RuntimePort & {
  prepare(signal?: AbortSignal): Promise<void>;
  preflightImage(
    image: string,
  ): Promise<{ filename: string; checksum: string }[]>;
};
export type RuntimeFactory = (
  directory: string,
  installation: Installation,
  environment: Record<string, string>,
) => FreshRuntimePort;
export const QUIESCENCE_NAME = "writer-quiescence.json";
export const CONTAINER_JOURNAL = "/var/lib/opensitechat/privacy-journal";
export const CONTAINER_MIRROR = "/var/lib/opensitechat/privacy-journal-mirror";
export const CONTAINER_SPOOL = "/app/.data/portability-spool";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function nests(parent: string, child: string) {
  const rel = relative(parent, child);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
  );
}

export function journalOutsideInstallation(
  directory: string,
  hostJournal: string,
  hostMirror: string,
) {
  for (const path of [hostJournal, hostMirror]) {
    if (!isAbsolute(path) || resolve(path) !== path)
      throw new OperationError("INVALID_DIRECTORY");
    if (path === "/tmp" || path.startsWith("/tmp/"))
      throw new OperationError("INVALID_DIRECTORY");
    if (
      nests(directory, path) ||
      nests(join(directory, "files"), path) ||
      nests(join(directory, "operations"), path) ||
      nests(join(directory, "cli"), path) ||
      path.includes(`${sep}rollback${sep}`) ||
      path.endsWith(`${sep}rollback`)
    )
      throw new OperationError("INVALID_DIRECTORY");
  }
  if (nests(hostJournal, hostMirror) || nests(hostMirror, hostJournal))
    throw new OperationError("INVALID_DIRECTORY");
}

export async function ownOperatorBind(path: string) {
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isDirectory() || (info.mode & 0o077) !== 0)
    throw new OperationError("INVALID_DIRECTORY");
  if (process.getuid?.() === 0) {
    await chown(path, 1000, 1000);
    const again = await lstat(path);
    if (again.uid !== 1000 || again.gid !== 1000)
      throw new OperationError("INVALID_DIRECTORY");
    return;
  }
  if (info.uid !== 1000) throw new OperationError("INVALID_DIRECTORY");
}

async function publishOwnedJson(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.partial`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(value));
      await file.sync();
    } finally {
      await file.close();
    }
    await rm(path, { force: true });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function writeQuiescenceProof(
  directory: string,
  installationId: string,
  project: string,
) {
  const proof = {
    schema_version: 1,
    installation_id: installationId,
    project,
    observed_services: [] as string[],
    nonce: randomBytes(32).toString("hex"),
    stopped_at: new Date().toISOString(),
  };
  await mkdir(join(directory, "operations"), { recursive: true, mode: 0o700 });
  await publishOwnedJson(join(directory, "operations", QUIESCENCE_NAME), proof);
  return proof;
}

export const MIGRATION_FENCE = "migration-retirement.json";

export async function migrationFence(directory: string) {
  const path = join(directory, "operations", MIGRATION_FENCE);
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const parsed = JSON.parse(await privateFile(path)) as {
    schema_version?: unknown;
    retirement_id?: unknown;
  };
  if (parsed.schema_version !== 1 || typeof parsed.retirement_id !== "string")
    throw new OperationError("VERIFICATION_FAILED");
  return parsed;
}

export async function invalidateQuiescence(directory: string) {
  await rm(join(directory, "operations", QUIESCENCE_NAME), { force: true });
}

export async function readQuiescenceProof(directory: string) {
  let raw: {
    schema_version?: unknown;
    installation_id?: unknown;
    project?: unknown;
    observed_services?: unknown;
    nonce?: unknown;
    stopped_at?: unknown;
    stopped?: unknown;
    trusted?: unknown;
  };
  try {
    raw = JSON.parse(
      await privateFile(join(directory, "operations", QUIESCENCE_NAME)),
    );
  } catch (error) {
    if (error instanceof OperationError && error.code === "VERIFICATION_FAILED")
      throw error;
    throw new OperationError("VERIFICATION_FAILED");
  }
  if (
    raw.schema_version !== 1 ||
    typeof raw.installation_id !== "string" ||
    typeof raw.project !== "string" ||
    !Array.isArray(raw.observed_services) ||
    raw.observed_services.length !== 0 ||
    typeof raw.nonce !== "string" ||
    !/^[0-9a-f]{64}$/.test(raw.nonce) ||
    typeof raw.stopped_at !== "string" ||
    !Number.isFinite(Date.parse(raw.stopped_at)) ||
    Object.hasOwn(raw, "stopped") ||
    Object.hasOwn(raw, "trusted")
  )
    throw new OperationError("VERIFICATION_FAILED");
  return {
    schema_version: 1 as const,
    installation_id: raw.installation_id,
    project: raw.project,
    observed_services: [] as const,
    nonce: raw.nonce,
    stopped_at: raw.stopped_at,
  };
}
export function parseEnvironment(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!m || Object.hasOwn(result, m[1]!))
      throw new OperationError("UNRECOGNIZED_INSTALLATION");
    result[m[1]!] = m[2]!;
  }
  return result;
}
export async function privateFile(path: string) {
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const s = await f.stat();
    if (!s.isFile() || s.size > 65536 || (s.mode & 0o077) !== 0)
      throw new OperationError("UNRECOGNIZED_INSTALLATION");
    return await f.readFile("utf8");
  } finally {
    await f.close();
  }
}
export async function acquireOperationLock(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new OperationError("UNRECOGNIZED_INSTALLATION");
  const path = join(directory, "operation.lock");
  const handle = await open(
    path,
    constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  await handle.close();
  if (process.getuid?.() === 0) await chown(path, 1000, 1000);
  const child = spawn(
    "flock",
    [
      "--nonblock",
      "--conflict-exit-code",
      "75",
      path,
      process.execPath,
      "-e",
      'process.stdout.write("locked\\n");process.stdin.resume();',
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  const exit = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", () => reject(new OperationError("OPERATION_BUSY")));
      child.stdout.once("data", (b) =>
        b.toString() === "locked\n"
          ? resolve()
          : reject(new OperationError("OPERATION_BUSY")),
      );
      child.once("exit", () => reject(new OperationError("OPERATION_BUSY")));
    });
    return {
      release: async () => {
        child.stdin.end();
        await exit;
      },
    };
  } catch (e) {
    child.stdin.end();
    await exit;
    throw e;
  }
}
export function publicUrl(value: string) {
  try {
    const u = new URL(value);
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.hash ||
      u.search ||
      u.pathname !== "/" ||
      !u.hostname ||
      /[^a-zA-Z0-9.:[\]-]/.test(u.host)
    )
      throw new Error();
    return u.origin;
  } catch {
    throw new OperationError("INVALID_PUBLIC_URL");
  }
}
function assertConfiguredJournal(
  directory: string,
  env: Record<string, string>,
) {
  const names = [
    "PRIVACY_JOURNAL_PATH",
    "PRIVACY_JOURNAL_MIRROR_PATH",
    "PRIVACY_ORIGIN_ID",
    "PRIVACY_LEDGER_ID",
    "PRIVACY_REQUIRED_FROM",
  ];
  const present = names.filter((name) => env[name]);
  if (present.length === 0) return;
  if (present.length !== names.length) throw new Error();
  if (
    env.PRIVACY_JOURNAL_PATH !== CONTAINER_JOURNAL ||
    env.PRIVACY_JOURNAL_MIRROR_PATH !== CONTAINER_MIRROR ||
    !UUID_RE.test(env.PRIVACY_ORIGIN_ID!) ||
    !UUID_RE.test(env.PRIVACY_LEDGER_ID!) ||
    !Number.isFinite(Date.parse(env.PRIVACY_REQUIRED_FROM!))
  )
    throw new Error();
  if (env.RUNTIME_ORIGIN_ID && env.RUNTIME_ORIGIN_ID !== env.PRIVACY_ORIGIN_ID)
    throw new Error();
  if (!env.OSC_PRIVACY_JOURNAL_MOUNT || !env.OSC_PRIVACY_JOURNAL_MIRROR_MOUNT)
    throw new Error();
  journalOutsideInstallation(
    directory,
    env.OSC_PRIVACY_JOURNAL_MOUNT,
    env.OSC_PRIVACY_JOURNAL_MIRROR_MOUNT,
  );
}

export async function writePrivacyEnv(
  directory: string,
  pins: {
    hostJournal: string;
    hostMirror: string;
    originId: string;
    ledgerId: string;
    requiredFrom: string;
  },
) {
  journalOutsideInstallation(directory, pins.hostJournal, pins.hostMirror);
  const path = join(directory, ".env");
  const current = parseEnvironment(await privateFile(path));
  const next = {
    ...current,
    OSC_PRIVACY_JOURNAL_MOUNT: pins.hostJournal,
    OSC_PRIVACY_JOURNAL_MIRROR_MOUNT: pins.hostMirror,
    PRIVACY_JOURNAL_PATH: CONTAINER_JOURNAL,
    PRIVACY_JOURNAL_MIRROR_PATH: CONTAINER_MIRROR,
    PRIVACY_ORIGIN_ID: pins.originId,
    PRIVACY_LEDGER_ID: pins.ledgerId,
    PRIVACY_REQUIRED_FROM: pins.requiredFrom,
  };
  const temporary = `${path}.${randomUUID()}.partial`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(
        `${Object.entries(next)
          .map(([key, value]) => `${key}=${value}`)
          .join("\n")}\n`,
      );
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    await syncDirectory(directory);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function readInstallation(directory: string) {
  if (!isAbsolute(directory) || resolve(directory) !== directory)
    throw new OperationError("UNRECOGNIZED_INSTALLATION");
  try {
    const s = await lstat(directory);
    if (!s.isDirectory() || s.isSymbolicLink() || (s.mode & 0o077) !== 0)
      throw new Error();
    const i = JSON.parse(
      await privateFile(join(directory, "installation.json")),
    ) as Installation;
    if (
      i.schema_version !== 1 ||
      !/^[0-9a-f-]{36}$/.test(i.installation_id) ||
      !/^[a-z][a-z0-9_-]{2,62}$/.test(i.project) ||
      !immutableImage(i.image) ||
      publicUrl(i.public_url) !== i.public_url ||
      i.storage !== "local" ||
      Object.keys(i).some(
        (k) =>
          ![
            "schema_version",
            "installation_id",
            "project",
            "image",
            "public_url",
            "storage",
            "created_at",
          ].includes(k),
      )
    )
      throw new Error();
    const env = parseEnvironment(await privateFile(join(directory, ".env")));
    if (env.S3_BUCKET) throw new OperationError("UNSUPPORTED_STORAGE");
    if (
      env.OSC_INSTALLATION_ID !== i.installation_id ||
      env.COMPOSE_PROJECT_NAME !== i.project ||
      env.OSC_APP_IMAGE !== i.image ||
      env.OSC_INSTALLATION_DIRECTORY !== directory ||
      env.OSC_FILES_MOUNT !== join(directory, "files") ||
      env.OSC_OPERATIONS_MOUNT !== join(directory, "operations") ||
      env.OPERATIONS_STATE_PATH !== "/app/.data/operations/state.json"
    )
      throw new Error();
    assertConfiguredJournal(directory, env);
    for (const folder of ["files", "operations", "cli"]) {
      const st = await lstat(join(directory, folder));
      if (!st.isDirectory() || st.isSymbolicLink()) throw new Error();
    }
    const ownedSpool = join(directory, "portability-spool");
    if (env.OSC_PORTABILITY_SPOOL_MOUNT !== undefined) {
      if (env.OSC_PORTABILITY_SPOOL_MOUNT !== ownedSpool) throw new Error();
      const spoolStat = await lstat(ownedSpool);
      if (
        !spoolStat.isDirectory() ||
        spoolStat.isSymbolicLink() ||
        (spoolStat.mode & 0o077) !== 0
      )
        throw new Error();
    }
    return { installation: i, env };
  } catch (e) {
    if (e instanceof OperationError) throw e;
    throw new OperationError("UNRECOGNIZED_INSTALLATION");
  }
}
export async function saveInstallation(
  directory: string,
  installation: Installation,
) {
  const path = join(directory, "installation.json"),
    temp = `${path}.${randomUUID()}.partial`;
  try {
    const f = await open(temp, "wx", 0o600);
    try {
      await f.writeFile(JSON.stringify(installation));
      await f.sync();
    } finally {
      await f.close();
    }
    await rename(temp, path);
    await syncDirectory(directory);
  } finally {
    await rm(temp, { force: true });
  }
}
export async function state(
  directory: string,
  value: OperationsState,
  appOwned = false,
) {
  const path = join(directory, "operations/state.json");
  if (!appOwned || process.getuid?.() !== 0) {
    await writeOperationsState(path, value);
    return;
  }
  // Publish only after UID1000 ownership is durable; readers never observe a root-only new state.
  const temporary = `${path}.owner-${randomUUID()}`;
  try {
    await writeOperationsState(temporary, value);
    await chown(temporary, 1000, 1000);
    const file = await open(temporary, constants.O_RDONLY);
    try {
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    await syncDirectory(join(directory, "operations"));
  } finally {
    await rm(temporary, { force: true });
  }
}
export async function existingState(directory: string) {
  return readOperationsState(join(directory, "operations/state.json"));
}
export async function createInstallation(
  directory: string,
  options: {
    image: string;
    publicUrl: string;
    project?: string;
    installationId?: string;
    appOwned?: boolean;
    secrets?: Record<string, string>;
    httpPort?: number;
    httpsPort?: number;
    templateDirectory?: string;
    privacy?: {
      hostJournal: string;
      hostMirror: string;
      originId?: string;
      ledgerId?: string;
      requiredFrom?: string;
    };
  },
): Promise<Installation> {
  if (
    !isAbsolute(directory) ||
    resolve(directory) !== directory ||
    /[\n\r\0$]/.test(directory)
  )
    throw new OperationError("INVALID_DIRECTORY");
  if (!immutableImage(options.image)) throw new OperationError("INVALID_IMAGE");
  const origin = publicUrl(options.publicUrl),
    installation_id = options.installationId ?? randomUUID(),
    project = options.project ?? `osc-${installation_id.slice(0, 12)}`;
  if (!/^[a-z][a-z0-9_-]{2,62}$/.test(project))
    throw new OperationError("INVALID_PROJECT");
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST")
      throw new OperationError("TARGET_EXISTS");
    throw e;
  }
  const installation: Installation = {
    schema_version: 1,
    installation_id,
    project,
    image: options.image,
    public_url: origin,
    storage: "local",
    created_at: new Date().toISOString(),
  };
  for (const folder of ["files", "operations", "cli", "portability-spool"]) {
    await mkdir(join(directory, folder), { mode: 0o700 });
    if (options.appOwned !== false)
      await chown(join(directory, folder), 1000, 1000);
  }
  const secret = () => randomBytes(32).toString("hex"),
    essential = options.secrets ?? {
      AUTH_SECRET: secret(),
      CREDENTIAL_MASTER_KEY: secret(),
      SESSION_HASH_KEY: secret(),
    };
  validateSecrets(essential);
  const environment = {
    APP_MODE: "selfhosted",
    PUBLIC_URL: origin,
    WIDGET_URL: origin,
    PUBLIC_HOST: new URL(origin).hostname,
    PORT: "4000",
    POSTGRES_PASSWORD: secret(),
    TENANT_DB_PASSWORD: secret(),
    AUTH_DB_PASSWORD: secret(),
    JOB_DB_PASSWORD: secret(),
    REALTIME_DB_PASSWORD: secret(),
    ...essential,
    SETUP_TOKEN: secret(),
    FROM_EMAIL: `OpenSiteChat <noreply@${new URL(origin).hostname}>`,
    OSC_APP_IMAGE: options.image,
    OSC_INSTALLATION_ID: installation_id,
    OSC_INSTALLATION_DIRECTORY: directory,
    COMPOSE_PROJECT_NAME: project,
    OSC_FILES_MOUNT: join(directory, "files"),
    OSC_PORTABILITY_SPOOL_MOUNT: join(directory, "portability-spool"),
    OSC_OPERATIONS_MOUNT: join(directory, "operations"),
    OSC_CLI_MOUNT: join(directory, "cli"),
    OPERATIONS_STATE_PATH: "/app/.data/operations/state.json",
    HTTP_PORT: String(options.httpPort ?? 80),
    HTTPS_PORT: String(options.httpsPort ?? 443),
  };
  if (options.privacy) {
    const hostJournal = options.privacy.hostJournal;
    const hostMirror = options.privacy.hostMirror;
    journalOutsideInstallation(directory, hostJournal, hostMirror);
    await mkdir(hostJournal, { recursive: true, mode: 0o700 });
    await mkdir(hostMirror, { recursive: true, mode: 0o700 });
    await chmod(hostJournal, 0o700);
    await chmod(hostMirror, 0o700);
    await ownOperatorBind(hostJournal);
    await ownOperatorBind(hostMirror);
    Object.assign(environment, {
      OSC_PRIVACY_JOURNAL_MOUNT: hostJournal,
      OSC_PRIVACY_JOURNAL_MIRROR_MOUNT: hostMirror,
    });
    if (
      options.privacy.originId &&
      options.privacy.ledgerId &&
      options.privacy.requiredFrom
    ) {
      Object.assign(environment, {
        PRIVACY_JOURNAL_PATH: CONTAINER_JOURNAL,
        PRIVACY_JOURNAL_MIRROR_PATH: CONTAINER_MIRROR,
        PRIVACY_ORIGIN_ID: options.privacy.originId,
        PRIVACY_LEDGER_ID: options.privacy.ledgerId,
        PRIVACY_REQUIRED_FROM: options.privacy.requiredFrom,
      });
    }
  }
  await writeFile(
    join(directory, ".env"),
    `${Object.entries(environment)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n")}\n`,
    { mode: 0o600, flag: "wx" },
  );
  const template =
    options.templateDirectory ??
    (process.env.OSC_COMPOSE_TEMPLATE_DIRECTORY || resolve("deploy/compose"));
  await copyFile(
    join(template, "compose.yaml"),
    join(directory, "compose.yaml"),
    constants.COPYFILE_EXCL,
  );
  await copyFile(
    join(template, "Caddyfile"),
    join(directory, "Caddyfile"),
    constants.COPYFILE_EXCL,
  );
  await saveInstallation(directory, installation);
  const now = new Date().toISOString();
  await state(
    directory,
    {
      schema_version: 1,
      installation_id,
      operation_id: randomUUID(),
      kind: "install",
      stage: "awaiting_setup",
      started_at: now,
      updated_at: now,
      target_image: options.image,
    },
    options.appOwned !== false,
  );
  return installation;
}
export class DockerRuntime implements RuntimePort {
  constructor(
    public directory: string,
    public installation: Installation,
    private environment: Record<string, string>,
    private commandRunner: typeof runPrivateCommand = runPrivateCommand,
  ) {}
  private async compose(
    args: string[],
    image = this.installation.image,
    signal?: AbortSignal,
    timeoutMs = 600000,
  ) {
    return this.commandRunner(
      "docker",
      [
        "compose",
        "--project-directory",
        this.directory,
        "--env-file",
        join(this.directory, ".env"),
        "--project-name",
        this.installation.project,
        ...(await this.composeFileArguments()),
        ...args,
      ],
      { signal, env: { OSC_APP_IMAGE: image }, timeoutMs },
    );
  }
  private async composeFileArguments(): Promise<string[]> {
    const files = [join(this.directory, "compose.yaml")];
    const override = await ensurePortabilityOverride(this.directory);
    if (override) {
      await ensurePortabilitySpool(this.directory);
      files.push(override);
    }
    return files.flatMap((file) => ["--file", file]);
  }
  async deploymentConfig(signal?: AbortSignal) {
    return this.compose(
      ["--profile", "privacy", "config", "--format", "json"],
      this.installation.image,
      signal,
    );
  }
  async assertOwned() {
    const installedEnv = parseEnvironment(
      await privateFile(join(this.directory, ".env")),
    );
    const spoolRequired = portabilitySpoolRequired(
      this.directory,
      installedEnv,
      await readInstalledCompose(this.directory),
    );
    const containers = (
      await this.commandRunner("docker", [
        "ps",
        "-aq",
        "--filter",
        `label=com.docker.compose.project=${this.installation.project}`,
      ])
    )
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    for (const id of containers) {
      const labels = JSON.parse(
        await this.commandRunner("docker", [
          "inspect",
          "--format",
          "{{json .Config.Labels}}",
          id,
        ]),
      );
      if (
        labels["io.opensitechat.installation"] !==
        this.installation.installation_id
      )
        throw new OperationError("UNRECOGNIZED_INSTALLATION");
    }
    for (const id of containers) {
      const service = (
        await this.commandRunner("docker", [
          "inspect",
          "--format",
          '{{index .Config.Labels "com.docker.compose.service"}}',
          id,
        ])
      ).trim();
      if (service === "api" || service === "worker") {
        const mounts = JSON.parse(
          await this.commandRunner("docker", [
            "inspect",
            "--format",
            "{{json .Mounts}}",
            id,
          ]),
        ) as { Destination: string; Source: string; Type: string }[];
        const expected: [string, string][] = [
          ["files", "/app/.data/files"],
          ["operations", "/app/.data/operations"],
          ["cli", "/app/.data/cli"],
        ];
        if (spoolRequired)
          expected.splice(1, 0, ["portability-spool", CONTAINER_SPOOL]);
        for (const [folder, destination] of expected)
          if (
            !mounts.some(
              (m) =>
                m.Destination === destination &&
                m.Type === "bind" &&
                m.Source === join(this.directory, folder),
            )
          )
            throw new OperationError("UNRECOGNIZED_INSTALLATION");
        const ownedSpool = join(this.directory, "portability-spool");
        const spoolMounts = mounts.filter(
          (mount) => mount.Destination === CONTAINER_SPOOL,
        );
        if (
          spoolMounts.length > 1 ||
          spoolMounts.some(
            (mount) => mount.Type !== "bind" || mount.Source !== ownedSpool,
          ) ||
          (spoolRequired && spoolMounts.length !== 1)
        )
          throw new OperationError("UNRECOGNIZED_INSTALLATION");
        const journal = installedEnv.OSC_PRIVACY_JOURNAL_MOUNT;
        const mirror = installedEnv.OSC_PRIVACY_JOURNAL_MIRROR_MOUNT;
        if (journal && mirror) {
          for (const [source, destination] of [
            [journal, CONTAINER_JOURNAL],
            [mirror, CONTAINER_MIRROR],
          ])
            if (
              !mounts.some(
                (m) =>
                  m.Destination === destination &&
                  m.Type === "bind" &&
                  m.Source === source,
              )
            )
              throw new OperationError("UNRECOGNIZED_INSTALLATION");
        }
      }
    }
    for (const kind of ["volume", "network"]) {
      const ids = (
        await this.commandRunner("docker", [
          kind,
          "ls",
          "--quiet",
          "--filter",
          `label=com.docker.compose.project=${this.installation.project}`,
        ])
      )
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      for (const id of ids) {
        const labels = JSON.parse(
          await this.commandRunner("docker", [
            kind,
            "inspect",
            "--format",
            "{{json .Labels}}",
            id,
          ]),
        );
        if (
          labels["io.opensitechat.installation"] !==
          this.installation.installation_id
        )
          throw new OperationError("UNRECOGNIZED_INSTALLATION");
      }
    }
    if (!containers.length)
      throw new OperationError("UNRECOGNIZED_INSTALLATION");
  }
  async runningServices() {
    return (await this.compose(["ps", "--services", "--status", "running"]))
      .trim()
      .split(/\s+/)
      .filter((x) => ["api", "worker", "proxy"].includes(x));
  }
  async stopWriters(signal?: AbortSignal) {
    await this.assertOwned();
    await this.compose(
      ["stop", "--timeout", "30", "proxy", "api", "worker"],
      undefined,
      signal,
    );
    const running = await this.runningServices();
    if (running.length) throw new OperationError("VERIFICATION_FAILED");
    await writeQuiescenceProof(
      this.directory,
      this.installation.installation_id,
      this.installation.project,
    );
    if (process.getuid?.() === 0) {
      const proof = join(this.directory, "operations", QUIESCENCE_NAME);
      await chown(proof, 1000, 1000);
      const owned = await lstat(proof);
      if (
        owned.isSymbolicLink() ||
        !owned.isFile() ||
        owned.uid !== 1000 ||
        owned.gid !== 1000 ||
        (owned.mode & 0o077) !== 0
      )
        throw new OperationError("VERIFICATION_FAILED");
    }
  }
  async startServices(services: string[], image: string, signal?: AbortSignal) {
    if (await migrationFence(this.directory))
      throw new OperationError("MIGRATION_RETIRED");
    await invalidateQuiescence(this.directory);
    if (services.length)
      await this.compose(
        ["up", "--detach", "--no-deps", ...services],
        image,
        signal,
      );
  }
  async migrate(image: string, signal?: AbortSignal) {
    await this.compose(["run", "--rm", "--no-deps", "migrate"], image, signal);
  }
  async runPrivacyCommand(
    args: string[],
    env: Record<string, string>,
    signal?: AbortSignal,
    volumes: { host: string; container: string; readOnly?: boolean }[] = [],
  ) {
    const prefix = [
      "compose",
      "--profile",
      "privacy",
      "--project-directory",
      this.directory,
      "--env-file",
      join(this.directory, ".env"),
      "--project-name",
      this.installation.project,
      ...(await this.composeFileArguments()),
      "run",
      "--rm",
      "--no-deps",
      "--user",
      "1000:1000",
    ];
    const extra = [
      ...volumes.flatMap((volume) => [
        "--volume",
        `${volume.host}:${volume.container}${volume.readOnly ? ":ro" : ""}`,
      ]),
      ...Object.entries(env).flatMap(([key, value]) => [
        "--env",
        `${key}=${value}`,
      ]),
      "privacy",
      "node",
      "dist/privacy-operations.mjs",
      ...args,
    ];
    return this.commandRunner("docker", [...prefix, ...extra], {
      signal,
      env: { OSC_APP_IMAGE: this.installation.image },
      timeoutMs: 600000,
    });
  }
  async prepare(signal?: AbortSignal) {
    await this.compose(
      ["up", "--detach", "--wait", "postgres"],
      undefined,
      signal,
    );
  }
  async verifyHealth(
    signal?: AbortSignal,
    mode: "ready" | "runtime" = "ready",
  ) {
    const deadline = Date.now() + 60000;
    while (true) {
      try {
        await this.compose(
          [
            "exec",
            "-T",
            "api",
            "node",
            "-e",
            `fetch("http://localhost:4000/health/${mode}",{signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))`,
          ],
          undefined,
          signal,
          Math.max(1, Math.min(7000, deadline - Date.now())),
        );
        return;
      } catch (error) {
        if (signal?.aborted || Date.now() >= deadline) throw error;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(done, 1000);
          const abort = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            reject(new OperationError("COMMAND_FAILED"));
          };
          function done() {
            signal?.removeEventListener("abort", abort);
            resolve();
          }
          signal?.addEventListener("abort", abort, { once: true });
        });
      }
    }
  }
  async database() {
    const id = (await this.compose(["ps", "--quiet", "postgres"])).trim();
    if (!/^[a-f0-9]{12,64}$/.test(id))
      throw new OperationError("UNRECOGNIZED_INSTALLATION");
    const labels = JSON.parse(
      await runPrivateCommand("docker", [
        "inspect",
        "--format",
        "{{json .Config.Labels}}",
        id,
      ]),
    );
    if (
      labels["io.opensitechat.installation"] !==
      this.installation.installation_id
    )
      throw new OperationError("UNRECOGNIZED_INSTALLATION");
    const ips = JSON.parse(
      await runPrivateCommand("docker", [
        "inspect",
        "--format",
        "{{json .NetworkSettings.Networks}}",
        id,
      ]),
    );
    const ip = (Object.values(ips)[0] as { IPAddress?: string })?.IPAddress;
    if (!ip || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip))
      throw new OperationError("UNRECOGNIZED_INSTALLATION");
    return new PostgresOperations(
      `postgresql://postgres:${encodeURIComponent(this.environment.POSTGRES_PASSWORD!)}@${ip}:5432/opensitechat`,
    );
  }
  async preflightImage(image: string) {
    if (!immutableImage(image)) throw new OperationError("INVALID_IMAGE");
    await runPrivateCommand("docker", [
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      image,
    ]);
    const raw = await runPrivateCommand("docker", [
      "run",
      "--rm",
      "--network",
      "none",
      "--label",
      `io.opensitechat.installation=${this.installation.installation_id}`,
      image,
      "node",
      "--input-type=module",
      "-e",
      'import{migrationFiles}from"./dist/migrate.mjs";import{readFile}from"node:fs/promises";import{createHash}from"node:crypto";const rows=[];for(const filename of await migrationFiles())rows.push({filename,checksum:createHash("sha256").update(await readFile("packages/db/migrations/"+filename)).digest("hex")});console.log(JSON.stringify(rows));',
    ]);
    const migrations = JSON.parse(raw) as {
      filename: string;
      checksum: string;
    }[];
    if (
      !Array.isArray(migrations) ||
      !migrations.length ||
      migrations.some(
        (m) =>
          !/^\d{4,}-[a-z0-9-]+\.sql$/.test(m.filename) ||
          !/^[a-f0-9]{64}$/.test(m.checksum),
      )
    )
      throw new OperationError("INVALID_IMAGE");
    return migrations;
  }
}
export async function refuseProject(project: string) {
  for (const args of [
    ["ps", "-aq"],
    ["volume", "ls", "--quiet"],
    ["network", "ls", "--quiet"],
  ])
    if (
      (
        await runPrivateCommand("docker", [
          ...args,
          "--filter",
          `label=com.docker.compose.project=${project}`,
        ])
      ).trim()
    )
      throw new OperationError("TARGET_EXISTS");
}

export function ownedSpoolPath(directory: string): string {
  return join(directory, "portability-spool");
}

const PORTABILITY_OVERRIDE = "portability-runtime.compose.yaml";

function yamlCode(line: string): string {
  let quote = "";
  let code = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      code += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "#") break;
    if (ch === "'" || ch === '"') quote = ch;
    code += ch;
  }
  return code;
}

function composeDeclaresPortability(raw: string): boolean {
  return raw.split(/\r?\n/).some((line) => {
    const code = yamlCode(line).trim();
    if (!code) return false;
    if (
      /^(?:-\s+)?(?:PORTABILITY_SPOOL_PATH|OSC_PORTABILITY_SPOOL_MOUNT)\s*[:=]/.test(
        code,
      )
    )
      return true;
    if (/^portability_spool\s*:/.test(code)) return true;
    if (!code.startsWith("-") || !code.includes(":")) return false;
    return /(?:^|[/:'"\s{])portability(?:-spool|_spool)(?:$|[/:'"\s}])/.test(
      code,
    );
  });
}

export function portabilitySpoolRequired(
  directory: string,
  env: Record<string, string>,
  composeRaw: string,
): boolean {
  const flag = env.OSC_PORTABILITY_SPOOL_MOUNT;
  const legacy = flag === undefined && !composeDeclaresPortability(composeRaw);
  if (legacy) return false;
  if (flag !== undefined && flag !== ownedSpoolPath(directory))
    throw new OperationError("UNRECOGNIZED_INSTALLATION");
  return true;
}

async function readInstalledCompose(directory: string): Promise<string> {
  const path = join(directory, "compose.yaml");
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isFile() || info.size > 65536)
    throw new OperationError("UNRECOGNIZED_INSTALLATION");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

function portabilityOverrideDocument(directory: string): string {
  const spool = ownedSpoolPath(directory);
  if (/[\n\r']/.test(spool))
    throw new OperationError("UNRECOGNIZED_INSTALLATION");
  const spoolMount = `'${spool.replaceAll("$", () => "$$")}:${CONTAINER_SPOOL}'`;
  const journalMount = `'\${OSC_PRIVACY_JOURNAL_MOUNT:-/var/lib/opensitechat/privacy-journal}:${CONTAINER_JOURNAL}'`;
  const mirrorMount = `'\${OSC_PRIVACY_JOURNAL_MIRROR_MOUNT:-/var/lib/opensitechat/privacy-journal-mirror}:${CONTAINER_MIRROR}'`;
  const portable = `    environment:
      TMPDIR: /var/tmp
      PORTABILITY_SPOOL_PATH: ${CONTAINER_SPOOL}
    volumes:
      - ${spoolMount}
      - ${journalMount}
      - ${mirrorMount}`;
  return `services:
  migrate:
${portable}
  api:
${portable}
  worker:
${portable}
  privacy:
    image: \${OSC_APP_IMAGE:?}
    user: "1000:1000"
    restart: "no"
    profiles: ["privacy"]
    env_file: [.env]
    labels:
      io.opensitechat.installation: \${OSC_INSTALLATION_ID:?}
    command: ["node", "dist/privacy-operations.mjs"]
    environment:
      DATABASE_URL: postgresql://osc_tenant:\${TENANT_DB_PASSWORD:?}@postgres:5432/opensitechat
      AUTH_DATABASE_URL: postgresql://osc_auth:\${AUTH_DB_PASSWORD:?}@postgres:5432/opensitechat
      JOB_DATABASE_URL: postgresql://osc_job:\${JOB_DB_PASSWORD:?}@postgres:5432/opensitechat
      REALTIME_DATABASE_URL: postgresql://osc_realtime:\${REALTIME_DB_PASSWORD:?}@postgres:5432/opensitechat
      STORAGE_PATH: /app/.data/files
      TMPDIR: /var/tmp
      PORTABILITY_SPOOL_PATH: ${CONTAINER_SPOOL}
    volumes:
      - '\${OSC_FILES_MOUNT:?}:/app/.data/files'
      - ${spoolMount}
      - '\${OSC_OPERATIONS_MOUNT:?}:/app/.data/operations'
      - ${journalMount}
      - ${mirrorMount}
`;
}

async function writePrivateFile(directory: string, path: string, body: string) {
  const temporary = `${path}.${randomUUID()}.partial`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(body);
      await file.sync();
    } finally {
      await file.close();
    }
    await chmod(temporary, 0o600);
    await rename(temporary, path);
    await syncDirectory(directory);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function ensurePortabilityOverride(
  directory: string,
): Promise<string | undefined> {
  const path = join(directory, PORTABILITY_OVERRIDE);
  const expected = portabilityOverrideDocument(directory);
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new OperationError("UNRECOGNIZED_INSTALLATION");
    await writePrivateFile(directory, path, expected);
    return path;
  }
  if (info.isSymbolicLink() || !info.isFile() || (info.mode & 0o777) !== 0o600)
    throw new OperationError("UNRECOGNIZED_INSTALLATION");
  if ((await privateFile(path)) !== expected)
    throw new OperationError("UNRECOGNIZED_INSTALLATION");
  return path;
}

function withOwnedSpoolMount(directory: string, raw: string): string {
  const mount = ownedSpoolPath(directory);
  const key = "OSC_PORTABILITY_SPOOL_MOUNT";
  if (!raw.includes(`${key}=`)) {
    return raw.endsWith("\n")
      ? `${raw}${key}=${mount}\n`
      : `${raw}\n${key}=${mount}\n`;
  }
  if (parseEnvironment(raw)[key] !== mount)
    throw new OperationError("UNRECOGNIZED_INSTALLATION");
  return raw;
}

export async function ensurePortabilitySpool(
  directory: string,
  options?: { empty?: boolean },
): Promise<string> {
  const path = ownedSpoolPath(directory);
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new OperationError("UNRECOGNIZED_INSTALLATION");
    if (process.getuid?.() !== 0)
      throw new OperationError("UNRECOGNIZED_INSTALLATION");
    await mkdir(path, { mode: 0o700 });
    await chown(path, 1000, 1000);
    info = await lstat(path);
    if (info.uid !== 1000 || info.gid !== 1000)
      throw new OperationError("UNRECOGNIZED_INSTALLATION");
  }
  if (info.isSymbolicLink() || !info.isDirectory() || (info.mode & 0o077) !== 0)
    throw new OperationError("UNRECOGNIZED_INSTALLATION");
  if (options?.empty) {
    for (const name of await readdir(path)) {
      const child = join(path, name);
      const childInfo = await lstat(child);
      if (childInfo.isSymbolicLink()) await rm(child, { force: true });
      else await rm(child, { recursive: true, force: true });
    }
  }
  return path;
}

export async function recordOwnedSpoolMount(directory: string) {
  const path = join(directory, ".env");
  const raw = await privateFile(path);
  const next = withOwnedSpoolMount(directory, raw);
  if (next === raw) return;
  const temporary = `${path}.${randomUUID()}.partial`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(next);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    await syncDirectory(directory);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function activateImage(
  directory: string,
  installation: Installation,
  image: string,
) {
  await ensurePortabilitySpool(directory);
  await ensurePortabilityOverride(directory);
  const path = join(directory, ".env"),
    raw = await privateFile(path),
    temporary = `${path}.${randomUUID()}.partial`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(
        withOwnedSpoolMount(
          directory,
          raw.replace(/^OSC_APP_IMAGE=.*$/m, `OSC_APP_IMAGE=${image}`),
        ),
      );
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    await saveInstallation(directory, { ...installation, image });
    await syncDirectory(directory);
  } finally {
    await rm(temporary, { force: true });
  }
}
export async function ownRestoredFiles(directory: string) {
  await ensurePortabilitySpool(directory, { empty: true });
  await recordOwnedSpoolMount(directory);
  const walk = async (path: string) => {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new OperationError("FILE_MISSING");
    if (info.isDirectory())
      for (const child of await (await import("node:fs/promises")).readdir(
        path,
      ))
        await walk(join(path, child));
    await chown(path, 1000, 1000);
  };
  await walk(join(directory, "files"));
}

const OWNED_PROCESS = `
const fs = require("node:fs");
let running = ["api", "worker", "proxy"];
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.startsWith("stop ")) {
      running = [];
      process.stdout.write("stopped " + line.slice(5) + "\\n");
    } else if (line === "services") {
      process.stdout.write("services " + running.join(",") + "\\n");
    } else if (line.startsWith("start ")) {
      running = line.slice(6).split(",").filter(Boolean);
      process.stdout.write("started " + running.join(",") + "\\n");
    } else if (line === "owned") {
      process.stdout.write("owned " + process.pid + "\\n");
    } else if (line === "exit") {
      process.exit(0);
    }
  }
});
`;

export class OwnedProcessRuntime implements FreshRuntimePort {
  private constructor(
    readonly directory: string,
    readonly installation: Installation,
    private readonly child: ReturnType<typeof spawn>,
    private readonly pending: string[],
  ) {}
  static async open(input: {
    directory: string;
    installation: Installation;
  }): Promise<OwnedProcessRuntime> {
    if (!UUID_RE.test(input.installation.installation_id))
      throw new OperationError("UNRECOGNIZED_INSTALLATION");
    await mkdir(join(input.directory, "operations"), {
      recursive: true,
      mode: 0o700,
    });
    const child = spawn(process.execPath, ["-e", OWNED_PROCESS], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    const runtime = new OwnedProcessRuntime(
      input.directory,
      input.installation,
      child,
      [],
    );
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      runtime.pending.push(...chunk.split("\n").filter(Boolean));
    });
    const owned = await runtime.request("owned", "owned ");
    if (owned !== String(child.pid))
      throw new OperationError("UNRECOGNIZED_INSTALLATION");
    return runtime;
  }
  private request(command: string, prefix: string): Promise<string> {
    if (!this.child.pid || this.child.exitCode !== null)
      return Promise.reject(new OperationError("UNRECOGNIZED_INSTALLATION"));
    const line = this.pending.findIndex((item) => item.startsWith(prefix));
    if (line >= 0) {
      const found = this.pending.splice(line, 1)[0]!;
      return Promise.resolve(found.slice(prefix.length));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new OperationError("VERIFICATION_FAILED"));
      }, 5000);
      const onData = () => {
        const index = this.pending.findIndex((item) => item.startsWith(prefix));
        if (index < 0) return;
        cleanup();
        resolve(this.pending.splice(index, 1)[0]!.slice(prefix.length));
      };
      const onExit = () => {
        cleanup();
        reject(new OperationError("UNRECOGNIZED_INSTALLATION"));
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.child.stdout?.off("data", onData);
        this.child.off("exit", onExit);
      };
      this.child.stdout?.on("data", onData);
      this.child.once("exit", onExit);
      this.child.stdin!.write(`${command}\n`);
    });
  }
  async assertOwned() {
    try {
      process.kill(this.child.pid ?? 0, 0);
    } catch {
      throw new OperationError("UNRECOGNIZED_INSTALLATION");
    }
    const pid = await this.request("owned", "owned ");
    if (pid !== String(this.child.pid))
      throw new OperationError("UNRECOGNIZED_INSTALLATION");
  }
  async runningServices() {
    if (this.child.exitCode !== null)
      throw new OperationError("UNRECOGNIZED_INSTALLATION");
    const body = await this.request("services", "services ");
    return body.split(",").filter((service) => service.length > 0);
  }
  async stopWriters() {
    await this.assertOwned();
    const nonce = randomBytes(16).toString("hex");
    const ack = await this.request(`stop ${nonce}`, "stopped ");
    if (ack !== nonce) throw new OperationError("VERIFICATION_FAILED");
    if ((await this.runningServices()).length)
      throw new OperationError("VERIFICATION_FAILED");
    await writeQuiescenceProof(
      this.directory,
      this.installation.installation_id,
      this.installation.project,
    );
  }
  async startServices(services: string[]) {
    if (await migrationFence(this.directory))
      throw new OperationError("MIGRATION_RETIRED");
    await invalidateQuiescence(this.directory);
    if (!services.length) return;
    const ack = await this.request(`start ${services.join(",")}`, "started ");
    if (ack !== services.join(","))
      throw new OperationError("VERIFICATION_FAILED");
  }
  async migrate(): Promise<void> {
    throw new OperationError("VERIFICATION_FAILED");
  }
  async prepare(): Promise<void> {
    throw new OperationError("VERIFICATION_FAILED");
  }
  async verifyHealth(): Promise<void> {
    throw new OperationError("VERIFICATION_FAILED");
  }
  async database(): Promise<PostgresOperations> {
    throw new OperationError("VERIFICATION_FAILED");
  }
  async preflightImage(): Promise<{ filename: string; checksum: string }[]> {
    throw new OperationError("VERIFICATION_FAILED");
  }
  async close() {
    if (this.child.exitCode !== null) return;
    this.child.stdin!.write("exit\n");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (this.child.pid) {
          try {
            process.kill(this.child.pid, "SIGKILL");
          } catch {
            /* already gone */
          }
        }
        resolve();
      }, 2000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
