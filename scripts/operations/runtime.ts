import { spawn } from "node:child_process";
import {
  mkdir,
  open,
  lstat,
  writeFile,
  copyFile,
  chown,
  rename,
  rm,
} from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve, isAbsolute } from "node:path";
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
    for (const folder of ["files", "operations", "cli"]) {
      const st = await lstat(join(directory, folder));
      if (!st.isDirectory() || st.isSymbolicLink()) throw new Error();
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
  for (const folder of ["files", "operations", "cli"]) {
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
    OSC_OPERATIONS_MOUNT: join(directory, "operations"),
    OSC_CLI_MOUNT: join(directory, "cli"),
    OPERATIONS_STATE_PATH: "/app/.data/operations/state.json",
    HTTP_PORT: String(options.httpPort ?? 80),
    HTTPS_PORT: String(options.httpsPort ?? 443),
  };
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
  private compose(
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
        "--file",
        join(this.directory, "compose.yaml"),
        ...args,
      ],
      { signal, env: { OSC_APP_IMAGE: image }, timeoutMs },
    );
  }
  async assertOwned() {
    const containers = (
      await runPrivateCommand("docker", [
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
    }
    for (const id of containers) {
      const service = (
        await runPrivateCommand("docker", [
          "inspect",
          "--format",
          '{{index .Config.Labels "com.docker.compose.service"}}',
          id,
        ])
      ).trim();
      if (service === "api" || service === "worker") {
        const mounts = JSON.parse(
          await runPrivateCommand("docker", [
            "inspect",
            "--format",
            "{{json .Mounts}}",
            id,
          ]),
        ) as { Destination: string; Source: string; Type: string }[];
        for (const [folder, destination] of [
          ["files", "/app/.data/files"],
          ["operations", "/app/.data/operations"],
          ["cli", "/app/.data/cli"],
        ])
          if (
            !mounts.some(
              (m) =>
                m.Destination === destination &&
                m.Type === "bind" &&
                m.Source === join(this.directory, folder!),
            )
          )
            throw new OperationError("UNRECOGNIZED_INSTALLATION");
      }
    }
    for (const kind of ["volume", "network"]) {
      const ids = (
        await runPrivateCommand("docker", [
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
          await runPrivateCommand("docker", [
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
    await this.compose(
      ["stop", "--timeout", "30", "proxy", "api", "worker"],
      undefined,
      signal,
    );
    if ((await this.runningServices()).length)
      throw new OperationError("VERIFICATION_FAILED");
  }
  async startServices(services: string[], image: string, signal?: AbortSignal) {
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

export async function activateImage(
  directory: string,
  installation: Installation,
  image: string,
) {
  const path = join(directory, ".env"),
    raw = await privateFile(path),
    temporary = `${path}.${randomUUID()}.partial`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(
        raw.replace(/^OSC_APP_IMAGE=.*$/m, `OSC_APP_IMAGE=${image}`),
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
