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
  journalOutsideInstallation,
  readQuiescenceProof,
  writePrivacyEnv,
  type RuntimePort,
  type RuntimeFactory,
  type Installation,
} from "./operations/runtime.js";
import {
  assertPins,
  containerPins,
  journalAnchor,
  readRetirementBinding,
  replayIndependentJournal,
  writeRetirementBinding,
  type OwnedJournalView,
  type PrivacyPins,
  type QuiescedRuntime,
} from "./operations/privacy-operations.js";
import type { OperationsState } from "../packages/contracts/src/operations.js";
import { resumeOperations } from "../apps/api/src/cli/setup.js";
export type OperationOptions = {
  runtime?: RuntimePort;
  signal?: AbortSignal;
  appOwned?: boolean;
};
export type ResumePaths = {
  sourceDirectory: string;
  hostJournal: string;
  hostMirror: string;
};
async function assertResumeDirectory(input: string) {
  if (typeof input !== "string" || input === "/" || /[\n\r\0,]/.test(input))
    throw new OperationError("INVALID_ARGUMENT");
  if (!input.startsWith("/") || input.endsWith("/") || input.includes("//"))
    throw new OperationError("INVALID_ARGUMENT");
  const segments = input.split("/");
  if (
    segments[0] !== "" ||
    segments
      .slice(1)
      .some((segment) => segment === "" || segment === "." || segment === "..")
  )
    throw new OperationError("INVALID_ARGUMENT");
  if (resolve(input) !== input) throw new OperationError("INVALID_ARGUMENT");
  let current = "";
  for (const segment of segments.slice(1)) {
    current += `/${segment}`;
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch {
      throw new OperationError("INVALID_ARGUMENT");
    }
    if (info.isSymbolicLink() || !info.isDirectory())
      throw new OperationError("INVALID_ARGUMENT");
  }
}
async function assertResumePaths(paths: ResumePaths) {
  await assertResumeDirectory(paths.sourceDirectory);
  await assertResumeDirectory(paths.hostJournal);
  await assertResumeDirectory(paths.hostMirror);
}
async function ownedJournalRead(
  runtime: DockerRuntime,
  sourceDirectory: string,
  targetDirectory: string,
  pins: PrivacyPins,
  signal?: AbortSignal,
): Promise<OwnedJournalView> {
  const sourceProof = await readQuiescenceProof(sourceDirectory);
  const targetProof = await readQuiescenceProof(targetDirectory);
  const raw = await runtime.runPrivacyCommand(
    ["journal"],
    {
      ...containerPins(pins),
      OSC_SOURCE_QUIESCENCE_FILE: "/run/osc/source-quiescence.json",
      OSC_TARGET_QUIESCENCE_FILE:
        "/app/.data/operations/writer-quiescence.json",
      OSC_SOURCE_QUIESCENCE_NONCE: sourceProof.nonce,
      OSC_TARGET_QUIESCENCE_NONCE: targetProof.nonce,
      OSC_SOURCE_INSTALLATION_ID: sourceProof.installation_id,
      OSC_TARGET_INSTALLATION_ID: targetProof.installation_id,
    },
    signal,
    [
      {
        host: join(sourceDirectory, "operations", "writer-quiescence.json"),
        container: "/run/osc/source-quiescence.json",
        readOnly: true,
      },
    ],
  );
  const parsed = JSON.parse(
    raw.trim().split("\n").pop() ?? "",
  ) as OwnedJournalView & {
    operation?: string;
  };
  if (parsed.operation !== "journal" || !parsed.head)
    throw new OperationError("VERIFICATION_FAILED");
  return parsed;
}

type ReplayProof = {
  ledger_id: string;
  origin_id: string;
  cursor: string;
  digest: string;
  pending_jobs: 0;
};

function replayProof(raw: string): ReplayProof {
  const parsed = JSON.parse(raw.trim().split("\n").pop() ?? "") as {
    ledger_id?: unknown;
    origin_id?: unknown;
    cursor?: unknown;
    digest?: unknown;
    pending_jobs?: unknown;
  };
  if (
    parsed.pending_jobs !== 0 ||
    typeof parsed.ledger_id !== "string" ||
    typeof parsed.origin_id !== "string" ||
    typeof parsed.cursor !== "string" ||
    typeof parsed.digest !== "string"
  )
    throw new OperationError("VERIFICATION_FAILED");
  return {
    ledger_id: parsed.ledger_id,
    origin_id: parsed.origin_id,
    cursor: parsed.cursor,
    digest: parsed.digest,
    pending_jobs: 0,
  };
}

function quiescedRuntime(
  runtime: Pick<
    QuiescedRuntime,
    "assertOwned" | "runningServices" | "stopWriters" | "startServices"
  >,
  directory: string,
  installation: Installation,
): QuiescedRuntime {
  return {
    directory,
    installation,
    assertOwned: () => runtime.assertOwned(),
    runningServices: () => runtime.runningServices(),
    stopWriters: (signal) => runtime.stopWriters(signal),
    startServices: (services, image, signal) =>
      runtime.startServices(services, image, signal),
  };
}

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
    privacy?: {
      hostJournal: string;
      hostMirror: string;
      requiredFrom: string;
      originId?: string;
    };
  } = {},
) {
  await absent(directory);
  if (!immutableImage(image)) throw new OperationError("INVALID_IMAGE");
  const installationId = randomUUID(),
    project = options.project ?? `osc-${installationId.slice(0, 12)}`;
  const privacy = options.privacy
    ? {
        hostJournal: resolve(options.privacy.hostJournal),
        hostMirror: resolve(options.privacy.hostMirror),
        originId: options.privacy.originId ?? randomUUID(),
        requiredFrom: options.privacy.requiredFrom,
      }
    : undefined;
  if (privacy)
    journalOutsideInstallation(
      directory,
      privacy.hostJournal,
      privacy.hostMirror,
    );
  await refuseProject(project);
  const installation = await createInstallation(directory, {
    image,
    publicUrl,
    project,
    installationId,
    httpPort: options.httpPort,
    httpsPort: options.httpsPort,
    ...(privacy
      ? {
          privacy: {
            hostJournal: privacy.hostJournal,
            hostMirror: privacy.hostMirror,
            originId: privacy.originId,
          },
        }
      : {}),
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
    if (privacy) {
      const raw = await runtime.runPrivacyCommand(
        ["enroll"],
        {
          OSC_OPERATOR_COMMAND: "install",
          OSC_ENROLL_JOURNAL_DIRECTORY: "/var/lib/opensitechat/privacy-journal",
          OSC_ENROLL_JOURNAL_MIRROR:
            "/var/lib/opensitechat/privacy-journal-mirror",
          OSC_ENROLL_ORIGIN_ID: privacy.originId,
          OSC_ENROLL_REQUIRED_FROM: privacy.requiredFrom,
        },
        options.signal,
      );
      const enrolled = JSON.parse(raw.trim().split("\n").pop() ?? "") as {
        ledger_id?: string;
        origin_id?: string;
        required_from?: string;
      };
      if (
        enrolled.origin_id !== privacy.originId ||
        enrolled.required_from !== privacy.requiredFrom ||
        !enrolled.ledger_id
      )
        throw new OperationError("VERIFICATION_FAILED");
      await writePrivacyEnv(directory, {
        ...privacy,
        ledgerId: enrolled.ledger_id,
      });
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
    sourceDirectory?: string;
    privacy?: PrivacyPins;
    sourceRuntime?: QuiescedRuntime;
    executePrivacy?: Parameters<typeof replayIndependentJournal>[0]["execute"];
    readOwnedJournal?: () => Promise<OwnedJournalView>;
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
    const privacy = options.privacy
      ? {
          ...options.privacy,
          hostJournal: resolve(options.privacy.hostJournal),
          hostMirror: resolve(options.privacy.hostMirror),
        }
      : undefined;
    if (privacy) {
      if (!options.sourceDirectory)
        throw new OperationError("INVALID_ARGUMENT");
      assertPins(privacy, [
        directory,
        resolve(options.sourceDirectory),
        verified.staging,
      ]);
    }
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
        ...(privacy ? { privacy } : {}),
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
      let anchor: ReturnType<typeof journalAnchor> | undefined;
      if (privacy && options.sourceDirectory) {
        const sourceDirectory = resolve(options.sourceDirectory);
        const sourceConfig = await readInstallation(sourceDirectory);
        if (
          sourceConfig.env.PRIVACY_ORIGIN_ID !== privacy.originId ||
          sourceConfig.env.PRIVACY_LEDGER_ID !== privacy.ledgerId ||
          sourceConfig.env.PRIVACY_REQUIRED_FROM !== privacy.requiredFrom ||
          sourceConfig.env.OSC_PRIVACY_JOURNAL_MOUNT !== privacy.hostJournal ||
          sourceConfig.env.OSC_PRIVACY_JOURNAL_MIRROR_MOUNT !==
            privacy.hostMirror
        )
          throw new OperationError("VERIFICATION_FAILED");
        const source =
          options.sourceRuntime ??
          new DockerRuntime(
            sourceDirectory,
            sourceConfig.installation,
            sourceConfig.env,
          );
        const target = quiescedRuntime(runtime, directory, installation);
        const execute =
          options.executePrivacy ??
          (async (request) => {
            if (!(runtime instanceof DockerRuntime))
              throw new OperationError("INVALID_ARGUMENT");
            const raw = await runtime.runPrivacyCommand(
              ["replay"],
              {
                ...containerPins(request.pins),
                OSC_SOURCE_QUIESCENCE_FILE: "/run/osc/source-quiescence.json",
                OSC_TARGET_QUIESCENCE_FILE:
                  "/app/.data/operations/writer-quiescence.json",
                OSC_SOURCE_QUIESCENCE_NONCE: request.sourceProof.nonce,
                OSC_TARGET_QUIESCENCE_NONCE: request.targetProof.nonce,
                OSC_SOURCE_INSTALLATION_ID: request.sourceProof.installation_id,
                OSC_TARGET_INSTALLATION_ID: request.targetProof.installation_id,
              },
              options.signal,
              [
                {
                  host: join(
                    source.directory,
                    "operations",
                    "writer-quiescence.json",
                  ),
                  container: "/run/osc/source-quiescence.json",
                  readOnly: true,
                },
              ],
            );
            return replayProof(raw);
          });
        const receipt = await replayIndependentJournal({
          source,
          target,
          pins: privacy,
          forbiddenRoots: [verified.staging],
          signal: options.signal,
          execute,
        });
        const readOwned =
          options.readOwnedJournal ??
          (async () => {
            if (!(runtime instanceof DockerRuntime))
              throw new OperationError("INVALID_ARGUMENT");
            return ownedJournalRead(
              runtime,
              source.directory,
              directory,
              privacy,
              options.signal,
            );
          });
        anchor = journalAnchor(privacy, receipt, readOwned);
        const anchored = await db.query(
          "SELECT installation.workspace_id::text AS workspace_id FROM installation WHERE installation.id=1",
        );
        const workspaceId = anchored.rows[0]?.workspace_id;
        if (typeof workspaceId !== "string")
          throw new OperationError("VERIFICATION_FAILED");
        await writeRetirementBinding(
          join(directory, "operations", "retirement.json"),
          [verified.staging, sourceDirectory],
          {
            sourceInstallationId: source.installation.installation_id,
            sourceWorkspaceId: workspaceId,
            targetWorkspaceId: workspaceId,
            archiveHash: verified.manifest_sha256,
            pins: privacy,
            head: { cursor: receipt.cursor, digest: receipt.digest },
          },
        );
        await writeFile(
          join(directory, "operations", "privacy-restore.json"),
          JSON.stringify({
            schema_version: 1,
            source_directory: sourceDirectory,
            ...privacy,
          }),
          { mode: 0o600 },
        );
      }
      await db.verify(verified.manifest.migrations, true, anchor);
      await db.verifyFiles(join(directory, "files"));
      await update(directory, value, "migrating", opOptions);
      await runtime.migrate(image, options.signal);
      await update(directory, value, "verifying", opOptions);
      await db.verify(expected, true, anchor);
      if (!privacy)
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
export async function resumeInstallation(
  directory: string,
  options: OperationOptions & {
    sourceRuntime?: QuiescedRuntime;
    executePrivacy?: Parameters<typeof replayIndependentJournal>[0]["execute"];
    readOwnedJournal?: () => Promise<OwnedJournalView>;
    resumePaths?: ResumePaths;
  } = {},
) {
  if (options.resumePaths) await assertResumePaths(options.resumePaths);
  const config = await readInstallation(directory);
  const prior = await existingState(directory);
  if (prior?.kind !== "restore" || prior.stage !== "verifying")
    throw new OperationError("INVALID_ARGUMENT");
  const planPath = join(directory, "operations", "privacy-restore.json");
  let planMissing = false;
  try {
    const planInfo = await lstat(planPath);
    if (planInfo.isSymbolicLink() || !planInfo.isFile())
      throw new OperationError("VERIFICATION_FAILED");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") planMissing = true;
    else if (error instanceof OperationError) throw error;
    else throw new OperationError("VERIFICATION_FAILED");
  }
  if (planMissing) {
    if (options.resumePaths) throw new OperationError("INVALID_ARGUMENT");
    const lock = await acquireOperationLock(join(directory, "operations"));
    let db: PostgresOperations | undefined;
    try {
      const targetPort =
        options.runtime ??
        new DockerRuntime(directory, config.installation, config.env);
      db = await targetPort.database();
      await resumeOperations(db, join(directory, "operations/state.json"), {
        hostLockHeld: true,
        databaseClearance: true,
      });
      await update(directory, prior, "idle", options);
      await targetPort.startServices(
        ["api", "proxy"],
        config.installation.image,
        options.signal,
      );
      return result("resume", prior.operation_id);
    } finally {
      await db?.close();
      await lock.release();
    }
  }
  const saved = JSON.parse(
    await privateFile(join(directory, "operations", "privacy-restore.json")),
  ) as PrivacyPins & { schema_version: number; source_directory: string };
  if (saved.schema_version !== 1 || !saved.source_directory)
    throw new OperationError("VERIFICATION_FAILED");
  if (
    options.resumePaths &&
    (options.resumePaths.sourceDirectory !== saved.source_directory ||
      options.resumePaths.hostJournal !== saved.hostJournal ||
      options.resumePaths.hostMirror !== saved.hostMirror)
  )
    throw new OperationError("INVALID_ARGUMENT");
  const pins: PrivacyPins = {
    hostJournal: saved.hostJournal,
    hostMirror: saved.hostMirror,
    originId: saved.originId,
    ledgerId: saved.ledgerId,
    requiredFrom: saved.requiredFrom,
  };
  assertPins(pins, [directory, saved.source_directory]);
  const sourceConfig = await readInstallation(saved.source_directory);
  const lock = await acquireOperationLock(join(directory, "operations"));
  let db: PostgresOperations | undefined;
  try {
    const source =
      options.sourceRuntime ??
      new DockerRuntime(
        saved.source_directory,
        sourceConfig.installation,
        sourceConfig.env,
      );
    const targetPort =
      options.runtime ??
      new DockerRuntime(directory, config.installation, config.env);
    const target = quiescedRuntime(targetPort, directory, config.installation);
    const execute =
      options.executePrivacy ??
      (async (request) => {
        if (!(targetPort instanceof DockerRuntime))
          throw new OperationError("INVALID_ARGUMENT");
        const raw = await targetPort.runPrivacyCommand(
          ["replay"],
          {
            ...containerPins(request.pins),
            OSC_SOURCE_QUIESCENCE_FILE: "/run/osc/source-quiescence.json",
            OSC_TARGET_QUIESCENCE_FILE:
              "/app/.data/operations/writer-quiescence.json",
            OSC_SOURCE_QUIESCENCE_NONCE: request.sourceProof.nonce,
            OSC_TARGET_QUIESCENCE_NONCE: request.targetProof.nonce,
            OSC_SOURCE_INSTALLATION_ID: request.sourceProof.installation_id,
            OSC_TARGET_INSTALLATION_ID: request.targetProof.installation_id,
          },
          options.signal,
          [
            {
              host: join(
                source.directory,
                "operations",
                "writer-quiescence.json",
              ),
              container: "/run/osc/source-quiescence.json",
              readOnly: true,
            },
          ],
        );
        return replayProof(raw);
      });
    const bound = await readRetirementBinding(
      join(directory, "operations", "retirement.json"),
      [saved.source_directory],
    );
    db = await targetPort.database();
    await resumeOperations(db, join(directory, "operations/state.json"), {
      hostLockHeld: true,
      trustedReplay: async () => {
        const receipt = await replayIndependentJournal({
          source,
          target,
          pins,
          forbiddenRoots: [],
          signal: options.signal,
          execute,
        });
        const rebound = await writeRetirementBinding(
          join(directory, "operations", "retirement.json"),
          [saved.source_directory],
          {
            retirementId: bound.retirement_id,
            sourceInstallationId: source.installation.installation_id,
            sourceWorkspaceId: bound.source_workspace_id,
            targetWorkspaceId: bound.target_workspace_id,
            archiveHash: bound.archive_hash,
            pins,
            head: { cursor: receipt.cursor, digest: receipt.digest },
          },
        );
        if (rebound.retirement_id !== bound.retirement_id)
          throw new OperationError("VERIFICATION_FAILED");
        const readOwned =
          options.readOwnedJournal ??
          (async () => {
            if (!(targetPort instanceof DockerRuntime))
              throw new OperationError("INVALID_ARGUMENT");
            return ownedJournalRead(
              targetPort,
              saved.source_directory,
              directory,
              pins,
              options.signal,
            );
          });
        await db!.verify(
          await db!.migrations(),
          true,
          journalAnchor(pins, receipt, readOwned),
        );
        return {
          ledger_id: receipt.ledger_id,
          origin_id: receipt.origin_id,
          cursor: receipt.cursor,
          digest: receipt.digest,
          pending_jobs: 0,
        };
      },
    });
    await update(directory, prior, "idle", options);
    await target.startServices(
      ["api", "proxy"],
      config.installation.image,
      options.signal,
    );
    return result("resume", prior.operation_id);
  } finally {
    await db?.close();
    await lock.release();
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
      "--privacy-journal",
      "--privacy-journal-mirror",
      "--privacy-origin-id",
      "--privacy-required-from",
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
      "--source-installation",
      "--privacy-journal",
      "--privacy-journal-mirror",
      "--privacy-origin-id",
      "--privacy-ledger-id",
      "--privacy-required-from",
    ],
    upgrade: ["--installation", "--image", "--backup-output"],
    resume: [
      "--installation",
      "--source-installation",
      "--privacy-journal",
      "--privacy-journal-mirror",
    ],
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
    else if (command === "install") {
      const journal = values["--privacy-journal"];
      const mirror = values["--privacy-journal-mirror"];
      const requiredFrom = values["--privacy-required-from"];
      const origin = values["--privacy-origin-id"];
      if (
        (journal || mirror || requiredFrom || origin) &&
        !(journal && mirror && requiredFrom)
      )
        throw new OperationError("INVALID_ARGUMENT");
      completed = await install(
        resolve(need("--directory")),
        need("--image"),
        need("--public-url"),
        {
          project: values["--project"],
          signal: abort.signal,
          ...ports(),
          ...(journal && mirror && requiredFrom
            ? {
                privacy: {
                  hostJournal: resolve(journal),
                  hostMirror: resolve(mirror),
                  requiredFrom,
                  originId: values["--privacy-origin-id"],
                },
              }
            : {}),
        },
      );
    } else if (command === "resume") {
      const sourceDirectory = values["--source-installation"];
      const hostJournal = values["--privacy-journal"];
      const hostMirror = values["--privacy-journal-mirror"];
      const resumeCount = [sourceDirectory, hostJournal, hostMirror].filter(
        (value) => value !== undefined,
      ).length;
      if (resumeCount !== 0 && resumeCount !== 3)
        throw new OperationError("INVALID_ARGUMENT");
      completed = await resumeInstallation(resolve(need("--installation")), {
        signal: abort.signal,
        ...(resumeCount === 3
          ? {
              resumePaths: {
                sourceDirectory: sourceDirectory!,
                hostJournal: hostJournal!,
                hostMirror: hostMirror!,
              },
            }
          : {}),
      });
    } else {
      const privacyNames = [
        "--source-installation",
        "--privacy-journal",
        "--privacy-journal-mirror",
        "--privacy-origin-id",
        "--privacy-ledger-id",
        "--privacy-required-from",
      ];
      const privacyCount = privacyNames.filter((name) => values[name]).length;
      if (privacyCount !== 0 && privacyCount !== privacyNames.length)
        throw new OperationError("INVALID_ARGUMENT");
      completed = await restoreInstallation(
        resolve(need("--archive")),
        resolve(need("--directory")),
        {
          image: values["--image"],
          publicUrl: need("--public-url"),
          project: values["--project"],
          signal: abort.signal,
          ...ports(),
          sourceDirectory: values["--source-installation"]
            ? resolve(values["--source-installation"])
            : undefined,
          ...(values["--privacy-journal"]
            ? {
                privacy: {
                  hostJournal: resolve(need("--privacy-journal")),
                  hostMirror: resolve(need("--privacy-journal-mirror")),
                  originId: need("--privacy-origin-id"),
                  ledgerId: need("--privacy-ledger-id"),
                  requiredFrom: need("--privacy-required-from"),
                },
              }
            : {}),
        },
      );
    }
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
        operation: [
          "install",
          "backup",
          "restore",
          "upgrade",
          "resume",
        ].includes(process.argv[2] ?? "")
          ? process.argv[2]
          : "unknown",
        code: safeError(e, "OPERATION_FAILED").code,
      }),
    );
    process.exitCode = 1;
  });
