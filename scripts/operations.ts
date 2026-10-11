import { mkdtemp, writeFile, rm, cp, lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  OperationError,
  writeArchive,
  verifyArchive,
  immutableImage,
} from "./operations/archive.js";
import type { PostgresOperations } from "./operations/postgres.js";
import {
  acquireOperationLock,
  readInstallation,
  existingState,
  state,
  createInstallation,
  DockerRuntime,
  refuseProject,
  activateImage,
  ownRestoredFiles,
  privateFile,
  type RuntimePort,
  type RuntimeFactory,
  type Installation,
} from "./operations/runtime.js";
import type { OperationsState } from "../packages/contracts/src/operations.js";
export type OperationOptions = {
  runtime?: RuntimePort;
  signal?: AbortSignal;
  appOwned?: boolean;
};
const result = (
  operation: string,
  operation_id: string,
  extra: Record<string, string> = {},
) => ({ ok: true, operation, operation_id, ...extra });
function safeError(error: unknown, fallback: string) {
  return error instanceof OperationError ? error : new OperationError(fallback);
}
async function absent(path: string) {
  try {
    await lstat(path);
    throw new OperationError("TARGET_EXISTS");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}
async function context(
  directory: string,
  kind: OperationsState["kind"],
  options: OperationOptions,
) {
  await readInstallation(directory);
  const lock = await acquireOperationLock(join(directory, "operations"));
  try {
    // Reread under the lock: an upgrade can finish between initial recognition and flock.
    const config = await readInstallation(directory),
      runtime =
        options.runtime ??
        new DockerRuntime(directory, config.installation, config.env);
    const prior = await existingState(directory);
    if (prior?.installation_id !== config.installation.installation_id)
      throw new OperationError("UNRECOGNIZED_INSTALLATION");
    if (
      prior?.stage !== "idle" &&
      !(kind === "install" && prior?.stage === "awaiting_setup")
    )
      throw new OperationError("OPERATION_BUSY");
    await runtime.assertOwned();
    const now = new Date().toISOString(),
      value: OperationsState = {
        schema_version: 1,
        installation_id: config.installation.installation_id,
        operation_id: randomUUID(),
        kind,
        stage: "quiescing",
        started_at: now,
        updated_at: now,
        previous_image: config.installation.image,
      };
    return { ...config, runtime, lock, value };
  } catch (e) {
    await lock.release();
    throw e;
  }
}
async function update(
  directory: string,
  value: OperationsState,
  stage: OperationsState["stage"],
  options: OperationOptions,
  extra: Partial<OperationsState> = {},
) {
  Object.assign(value, extra, { stage, updated_at: new Date().toISOString() });
  await state(directory, value, options.appOwned ?? !options.runtime);
}
async function snapshot(
  directory: string,
  output: string,
  db: PostgresOperations,
  installation: Installation,
  env: Record<string, string>,
  value: OperationsState,
  options: OperationOptions,
) {
  const staging = await mkdtemp("/var/tmp/osc-snapshot-");
  try {
    await update(directory, value, "snapshotting", options);
    await db.verifyFiles(join(directory, "files"));
    await cp(join(directory, "files"), join(staging, "files"), {
      recursive: true,
      dereference: false,
      force: false,
      errorOnExist: true,
    });
    await db.verifyFiles(join(staging, "files"));
    const secrets = Object.fromEntries(
      ["AUTH_SECRET", "CREDENTIAL_MASTER_KEY", "SESSION_HASH_KEY"].map((k) => [
        k,
        env[k],
      ]),
    );
    await writeFile(
      join(staging, "installation-secrets.json"),
      JSON.stringify(secrets),
      { mode: 0o600 },
    );
    await db.dump(join(staging, "database.dump"), options.signal);
    const manifest = await db.manifest(staging, {
      installation_id: installation.installation_id,
      image: installation.image,
    });
    await db.verify(manifest.migrations, true);
    await writeFile(join(staging, "manifest.json"), JSON.stringify(manifest), {
      mode: 0o600,
    });
    await update(directory, value, "snapshotting", options, {
      backup_id: manifest.backup_id,
    });
    const written = await writeArchive(staging, output, options.signal);
    return { manifest, ...written };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
export async function backupInstallation(
  directory: string,
  output: string,
  options: OperationOptions = {},
) {
  await absent(output);
  const c = await context(directory, "backup", options);
  let db: PostgresOperations | undefined,
    dbLock: Awaited<ReturnType<PostgresOperations["lock"]>> | undefined;
  try {
    await update(directory, c.value, "quiescing", options);
    const running = await c.runtime.runningServices();
    await c.runtime.stopWriters(options.signal);
    db = await c.runtime.database();
    dbLock = await db.lock();
    const signal = options.signal
      ? AbortSignal.any([options.signal, dbLock.signal])
      : dbLock.signal;
    const captured = await snapshot(
      directory,
      output,
      db,
      c.installation,
      c.env,
      c.value,
      { ...options, signal },
    );
    await update(directory, c.value, "idle", options);
    await c.runtime.startServices(running, c.installation.image, signal);
    if (running.includes("api")) await c.runtime.verifyHealth(signal);
    return result("backup", c.value.operation_id, {
      backup_id: captured.manifest.backup_id,
      manifest_sha256: captured.manifest_sha256,
    });
  } catch (e) {
    const error = safeError(e, "BACKUP_FAILED");
    await update(directory, c.value, "failed", options, {
      safe_error: error.code,
    }).catch(() => {});
    await c.runtime.stopWriters().catch(() => {});
    throw error;
  } finally {
    await dbLock?.release();
    await db?.close();
    await c.lock.release();
  }
}
export async function upgradeInstallation(
  directory: string,
  image: string,
  output: string,
  options: OperationOptions = {},
) {
  if (!immutableImage(image)) throw new OperationError("INVALID_IMAGE");
  await absent(output);
  const c = await context(directory, "upgrade", options);
  let db: PostgresOperations | undefined,
    dbLock: Awaited<ReturnType<PostgresOperations["lock"]>> | undefined;
  try {
    const expected =
      c.runtime instanceof DockerRuntime
        ? await c.runtime.preflightImage(image)
        : undefined;
    await update(directory, c.value, "quiescing", options, {
      target_image: image,
    });
    const running = await c.runtime.runningServices();
    await c.runtime.stopWriters(options.signal);
    db = await c.runtime.database();
    dbLock = await db.lock();
    const signal = options.signal
      ? AbortSignal.any([options.signal, dbLock.signal])
      : dbLock.signal;
    if (expected) {
      const current = await db.migrations();
      if (
        current.some(
          (m) =>
            !expected.some(
              (t) => t.filename === m.filename && t.checksum === m.checksum,
            ),
        )
      )
        throw new OperationError("VERIFICATION_FAILED");
    }
    const captured = await snapshot(
      directory,
      output,
      db,
      c.installation,
      c.env,
      c.value,
      { ...options, signal },
    );
    await update(directory, c.value, "migrating", options);
    try {
      await c.runtime.migrate(image, signal);
    } catch {
      throw new OperationError("MIGRATION_FAILED");
    }
    await update(directory, c.value, "verifying", options);
    await db.verifyFiles(join(directory, "files"));
    const migrations = expected ?? (await db.migrations());
    await db.verify(migrations, true);
    // Persist while gated so the API config does not change again after its preflight.
    await activateImage(directory, c.installation, image);
    await c.runtime.startServices(["api"], image, signal);
    await c.runtime.verifyHealth(signal, "runtime");
    if (!running.includes("api")) await c.runtime.stopWriters(signal);
    await update(directory, c.value, "idle", options);
    await c.runtime.startServices(running, image, signal);
    if (running.includes("api")) await c.runtime.verifyHealth(signal);
    return result("upgrade", c.value.operation_id, {
      backup_id: captured.manifest.backup_id,
      manifest_sha256: captured.manifest_sha256,
    });
  } catch (e) {
    const error = safeError(e, "VERIFICATION_FAILED");
    await update(directory, c.value, "failed", options, {
      safe_error: error.code,
    }).catch(() => {});
    await c.runtime.stopWriters().catch(() => {});
    throw error;
  } finally {
    await dbLock?.release();
    await db?.close();
    await c.lock.release();
  }
}
export async function install(
  directory: string,
  image: string,
  publicUrl: string,
  options: {
    project?: string;
    signal?: AbortSignal;
    httpPort?: number;
    httpsPort?: number;
  } = {},
) {
  await absent(directory);
  if (!immutableImage(image)) throw new OperationError("INVALID_IMAGE");
  const installationId = randomUUID(),
    project = options.project ?? `osc-${installationId.slice(0, 12)}`;
  await refuseProject(project);
  const installation = await createInstallation(directory, {
    image,
    publicUrl,
    project,
    installationId,
    httpPort: options.httpPort,
    httpsPort: options.httpsPort,
  });
  const config = await readInstallation(directory),
    runtime = new DockerRuntime(directory, installation, config.env),
    value = (await existingState(directory))!;
  const lock = await acquireOperationLock(join(directory, "operations"));
  try {
    const expected = await runtime.preflightImage(image);
    await update(directory, value, "migrating", {});
    await runtime.prepare(options.signal);
    await runtime.assertOwned();
    await runtime.migrate(image, options.signal);
    const db = await runtime.database();
    try {
      await db.verify(expected, false);
    } finally {
      await db.close();
    }
    await update(directory, value, "awaiting_setup", {});
    await runtime.startServices(
      ["api", "worker", "proxy"],
      image,
      options.signal,
    );
    return result("install", value.operation_id);
  } catch (e) {
    const error = safeError(e, "INSTALL_FAILED");
    await update(directory, value, "failed", {}, { safe_error: error.code });
    await runtime.stopWriters().catch(() => {});
    throw error;
  } finally {
    await lock.release();
  }
}
export async function restoreInstallation(
  archivePath: string,
  directory: string,
  options: {
    image?: string;
    publicUrl: string;
    project?: string;
    signal?: AbortSignal;
    httpPort?: number;
    httpsPort?: number;
    runtimeFactory?: RuntimeFactory;
    appOwned?: boolean;
  } = { publicUrl: "" },
) {
  await absent(directory);
  const verified = await verifyArchive(archivePath, { signal: options.signal });
  try {
    const image = options.image ?? verified.manifest.source.image;
    if (!immutableImage(image)) throw new OperationError("INVALID_IMAGE");
    const secrets = JSON.parse(
      await privateFile(join(verified.staging, "installation-secrets.json")),
    );
    const id = randomUUID(),
      project = options.project ?? `osc-${id.slice(0, 12)}`;
    await refuseProject(project);
    const installation = await createInstallation(directory, {
        image,
        publicUrl: options.publicUrl,
        project,
        installationId: id,
        secrets,
        httpPort: options.httpPort,
        httpsPort: options.httpsPort,
        appOwned: options.appOwned,
      }),
      config = await readInstallation(directory),
      runtime = options.runtimeFactory
        ? options.runtimeFactory(directory, installation, config.env)
        : new DockerRuntime(directory, installation, config.env),
      value = (await existingState(directory))!,
      lock = await acquireOperationLock(join(directory, "operations"));
    const opOptions: OperationOptions = {
      appOwned: options.appOwned ?? !options.runtimeFactory,
      signal: options.signal,
    };
    let db: PostgresOperations | undefined;
    try {
      Object.assign(value, {
        kind: "restore",
        backup_id: verified.manifest.backup_id,
      });
      await update(directory, value, "restoring", opOptions);
      const expected = await runtime.preflightImage(image);
      if (
        verified.manifest.migrations.some(
          (m) =>
            !expected.some(
              (t) => t.filename === m.filename && t.checksum === m.checksum,
            ),
        )
      )
        throw new OperationError("VERIFICATION_FAILED");
      await runtime.prepare(options.signal);
      await runtime.assertOwned();
      db = await runtime.database();
      await db.restore(join(verified.staging, "database.dump"), options.signal);
      await cp(join(verified.staging, "files"), join(directory, "files"), {
        recursive: true,
        dereference: false,
      });
      if (opOptions.appOwned) await ownRestoredFiles(directory);
      await db.verify(verified.manifest.migrations, true);
      await db.verifyFiles(join(directory, "files"));
      await update(directory, value, "migrating", opOptions);
      await runtime.migrate(image, options.signal);
      await update(directory, value, "verifying", opOptions);
      await db.verify(expected, true);
      await runtime.startServices(["api", "proxy"], image, options.signal);
      return result("restore", value.operation_id, {
        backup_id: verified.manifest.backup_id,
        manifest_sha256: verified.manifest_sha256,
      });
    } catch (e) {
      const error = safeError(e, "RESTORE_FAILED");
      await update(directory, value, "failed", opOptions, {
        safe_error: error.code,
      });
      await runtime.stopWriters().catch(() => {});
      throw error;
    } finally {
      await db?.close();
      await lock.release();
    }
  } finally {
    await verified.cleanup();
  }
}
async function main() {
  process.umask(0o077);
  const command = process.argv[2],
    args = process.argv.slice(3),
    values: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i],
      value = args[i + 1];
    if (!name?.startsWith("--") || !value || Object.hasOwn(values, name))
      throw new OperationError("INVALID_ARGUMENT");
    values[name] = value;
  }
  const allowed: Record<string, string[]> = {
    install: [
      "--directory",
      "--image",
      "--public-url",
      "--project",
      "--http-port",
      "--https-port",
    ],
    backup: ["--installation", "--output"],
    restore: [
      "--archive",
      "--directory",
      "--image",
      "--public-url",
      "--project",
      "--http-port",
      "--https-port",
    ],
    upgrade: ["--installation", "--image", "--backup-output"],
  };
  if (
    !command ||
    !allowed[command] ||
    Object.keys(values).some((k) => !allowed[command]!.includes(k))
  )
    throw new OperationError("INVALID_ARGUMENT");
  const need = (name: string) => {
      const v = values[name];
      if (!v) throw new OperationError("INVALID_ARGUMENT");
      return v;
    },
    abort = new AbortController();
  const interrupted = () => abort.abort();
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  const ports = () => {
    const port = (k: string) => {
      if (!values[k]) return undefined;
      const n = Number(values[k]);
      if (!Number.isInteger(n) || n < 1 || n > 65535)
        throw new OperationError("INVALID_ARGUMENT");
      return n;
    };
    return { httpPort: port("--http-port"), httpsPort: port("--https-port") };
  };
  try {
    let completed: ReturnType<typeof result>;
    if (command === "backup")
      completed = await backupInstallation(
        resolve(need("--installation")),
        resolve(need("--output")),
        { signal: abort.signal },
      );
    else if (command === "upgrade")
      completed = await upgradeInstallation(
        resolve(need("--installation")),
        need("--image"),
        resolve(need("--backup-output")),
        { signal: abort.signal },
      );
    else if (command === "install")
      completed = await install(
        resolve(need("--directory")),
        need("--image"),
        need("--public-url"),
        { project: values["--project"], signal: abort.signal, ...ports() },
      );
    else
      completed = await restoreInstallation(
        resolve(need("--archive")),
        resolve(need("--directory")),
        {
          image: values["--image"],
          publicUrl: need("--public-url"),
          project: values["--project"],
          signal: abort.signal,
          ...ports(),
        },
      );
    console.log(JSON.stringify(completed));
  } finally {
    process.removeListener("SIGINT", interrupted);
    process.removeListener("SIGTERM", interrupted);
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main().catch((e) => {
    console.error(
      JSON.stringify({
        ok: false,
        operation: ["install", "backup", "restore", "upgrade"].includes(
          process.argv[2] ?? "",
        )
          ? process.argv[2]
          : "unknown",
        code: safeError(e, "OPERATION_FAILED").code,
      }),
    );
    process.exitCode = 1;
  });
