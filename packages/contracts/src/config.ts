import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { createECDH, timingSafeEqual } from "node:crypto";
import {
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  fstatSync,
  readSync,
  closeSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
export const SaaSCLIProfilesSchema = Type.Array(
  Type.Object(
    {
      workspaceId: Type.String({
        pattern:
          "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
      }),
      kind: Type.Union([Type.Literal("codex"), Type.Literal("grok")]),
      binary: Type.String({ minLength: 1 }),
      authFile: Type.String({ minLength: 1 }),
      model: Type.Optional(Type.String({ maxLength: 200 })),
    },
    { additionalProperties: false },
  ),
  { maxItems: 100 },
);
function readSaaSProfiles(path?: string) {
  if (!path) return undefined;
  let fd: number | undefined;
  try {
    if (!isAbsolute(path)) throw new Error();
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 262144 || stat.mode & 0o077)
      throw new Error();
    const buffer = Buffer.alloc(262145);
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    if (count > 262144) throw new Error();
    const value = JSON.parse(buffer.subarray(0, count).toString("utf8"));
    if (!Value.Check(SaaSCLIProfilesSchema, value)) throw new Error();
    return value as Static<typeof SaaSCLIProfilesSchema>;
  } catch {
    throw new Error("INVALID_CLI_PROFILE_CONFIGURATION");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
export const ConfigSchema = Type.Object({
  telegram: Type.Optional(
    Type.Object(
      {
        botToken: Type.String({
          pattern: "^[0-9]{5,20}:[A-Za-z0-9_-]{20,200}$",
        }),
        botUsername: Type.String({ pattern: "^[A-Za-z0-9_]{5,32}$" }),
        webhookSecret: Type.String({ pattern: "^[A-Za-z0-9_-]{32,256}$" }),
      },
      { additionalProperties: false },
    ),
  ),
  saasCLIProfiles: Type.Optional(SaaSCLIProfilesSchema),
  cliProfiles: Type.Optional(
    Type.Array(
      Type.Object({
        kind: Type.Union([Type.Literal("codex"), Type.Literal("grok")]),
        binary: Type.String(),
        authFile: Type.String(),
        model: Type.Optional(Type.String()),
      }),
      { maxItems: 2 },
    ),
  ),
  mode: Type.Union([Type.Literal("selfhosted"), Type.Literal("saas")]),
  publicUrl: Type.String({ format: "uri" }),
  portabilityTemporaryBudgetBytes: Type.Optional(
    Type.String({ pattern: "^[1-9][0-9]*$", maxLength: 19 }),
  ),
  widgetUrl: Type.String({ format: "uri" }),
  migrationUrl: Type.String(),
  tenantUrl: Type.String(),
  authUrl: Type.String(),
  jobUrl: Type.String(),
  realtimeUrl: Type.String(),
  authSecret: Type.String({ minLength: 32 }),
  masterKey: Type.String({ minLength: 32 }),
  hashingKey: Type.String({ minLength: 32 }),
  setupToken: Type.String({ minLength: 32 }),
  operationsStatePath: Type.Optional(Type.String({ minLength: 1 })),
  storagePath: Type.String(),
  storageS3: Type.Optional(
    Type.Object({
      bucket: Type.String({ minLength: 1 }),
      region: Type.String({ minLength: 1 }),
      endpoint: Type.Optional(Type.String()),
      accessKeyId: Type.Optional(Type.String()),
      secretAccessKey: Type.Optional(Type.String()),
      forcePathStyle: Type.Boolean(),
    }),
  ),
  portability: Type.Optional(
    Type.Object(
      { spoolPath: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
  ),
  privacyJournal: Type.Optional(
    Type.Object(
      {
        directory: Type.String({ minLength: 1 }),
        backupDirectory: Type.String({ minLength: 1 }),
        originId: Type.String({ minLength: 1 }),
        ledgerId: Type.String({ minLength: 1 }),
        requiredFrom: Type.String({ minLength: 1 }),
      },
      { additionalProperties: false },
    ),
  ),
  transferJournal: Type.Optional(
    Type.Object(
      {
        directory: Type.String({ minLength: 1 }),
        backupDirectory: Type.String({ minLength: 1 }),
        originId: Type.String({ minLength: 1 }),
        ledgerId: Type.String({ minLength: 1 }),
        requiredFrom: Type.String({ minLength: 1 }),
      },
      { additionalProperties: false },
    ),
  ),
  runtimeOriginId: Type.Optional(Type.String({ minLength: 1 })),
  port: Type.Integer({ minimum: 1, maximum: 65535 }),
  log: Type.Boolean(),
  signup: Type.Boolean(),
  trustedProxyCidrs: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  smtpUrl: Type.Optional(Type.String()),
  fromEmail: Type.String(),
  pushVapid: Type.Optional(
    Type.Object({
      subject: Type.String(),
      publicKey: Type.String(),
      privateKey: Type.String(),
    }),
  ),
});

const PRIVACY_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PRIVACY_ISO =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{3})?Z$/;

function privacyUuid(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!PRIVACY_UUID.test(value))
    throw new Error("INVALID_PRIVACY_CONFIGURATION");
  return value;
}

function canonicalPrivacyTimestamp(value: string): string {
  const match = PRIVACY_ISO.exec(value);
  if (!match) throw new Error("INVALID_PRIVACY_CONFIGURATION");
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    throw new Error("INVALID_PRIVACY_CONFIGURATION");
  const normalized = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${match[7] ?? ".000"}Z`;
  if (new Date(normalized).toISOString() !== normalized)
    throw new Error("INVALID_PRIVACY_CONFIGURATION");
  return value;
}

function nests(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
  );
}

function absoluteStorePath(value: string): string {
  if (!isAbsolute(value)) throw new Error("INVALID_PRIVACY_CONFIGURATION");
  const resolved = resolve(value);
  if (
    value === "/tmp" ||
    value.startsWith("/tmp/") ||
    resolved === "/tmp" ||
    resolved.startsWith("/tmp/")
  )
    throw new Error("INVALID_PRIVACY_CONFIGURATION");
  return resolved;
}

function privacySettings(
  env: NodeJS.ProcessEnv,
  storagePath: string,
): {
  journal?: {
    directory: string;
    backupDirectory: string;
    originId: string;
    ledgerId: string;
    requiredFrom: string;
  };
  runtimeOriginId?: string;
} {
  const parts = [
    env.PRIVACY_JOURNAL_PATH,
    env.PRIVACY_JOURNAL_MIRROR_PATH,
    env.PRIVACY_ORIGIN_ID,
    env.PRIVACY_LEDGER_ID,
    env.PRIVACY_REQUIRED_FROM,
  ];
  const present = parts.filter((item) => item).length;
  if (present !== 0 && present !== parts.length)
    throw new Error("INVALID_PRIVACY_CONFIGURATION");
  const runtimeOriginId = privacyUuid(env.RUNTIME_ORIGIN_ID);
  if (!present) return { runtimeOriginId };
  const directory = absoluteStorePath(parts[0] as string);
  const backupDirectory = absoluteStorePath(parts[1] as string);
  const originId = privacyUuid(parts[2]);
  const ledgerId = privacyUuid(parts[3]);
  if (!originId || !ledgerId) throw new Error("INVALID_PRIVACY_CONFIGURATION");
  if (runtimeOriginId && runtimeOriginId !== originId)
    throw new Error("INVALID_PRIVACY_CONFIGURATION");
  const storage = resolve(storagePath);
  if (
    nests(directory, backupDirectory) ||
    nests(backupDirectory, directory) ||
    nests(directory, storage) ||
    nests(storage, directory) ||
    nests(backupDirectory, storage) ||
    nests(storage, backupDirectory)
  )
    throw new Error("INVALID_PRIVACY_CONFIGURATION");
  return {
    journal: {
      directory,
      backupDirectory,
      originId,
      ledgerId,
      requiredFrom: canonicalPrivacyTimestamp(parts[4] as string),
    },
    runtimeOriginId,
  };
}

function transferSettings(
  env: NodeJS.ProcessEnv,
  config: {
    storagePath: string;
    runtimeOriginId?: string;
    privacyJournal?: {
      directory: string;
      backupDirectory: string;
      originId: string;
      ledgerId: string;
      requiredFrom: string;
    };
    portability?: { spoolPath: string };
  },
):
  | {
      directory: string;
      backupDirectory: string;
      originId: string;
      ledgerId: string;
      requiredFrom: string;
    }
  | undefined {
  const parts = [
    env.TRANSFER_JOURNAL_PATH,
    env.TRANSFER_JOURNAL_MIRROR_PATH,
    env.TRANSFER_ORIGIN_ID,
    env.TRANSFER_LEDGER_ID,
    env.TRANSFER_REQUIRED_FROM,
  ];
  if (parts.filter((item) => item).length === 0) return undefined;
  let journal: {
    directory: string;
    backupDirectory: string;
    originId: string;
    ledgerId: string;
    requiredFrom: string;
  };
  try {
    const parsed = privacySettings(
      {
        PRIVACY_JOURNAL_PATH: parts[0],
        PRIVACY_JOURNAL_MIRROR_PATH: parts[1],
        PRIVACY_ORIGIN_ID: parts[2],
        PRIVACY_LEDGER_ID: parts[3],
        PRIVACY_REQUIRED_FROM: parts[4],
        RUNTIME_ORIGIN_ID: env.RUNTIME_ORIGIN_ID,
      },
      config.storagePath,
    );
    if (!parsed.journal) throw new Error("INVALID_PRIVACY_CONFIGURATION");
    journal = parsed.journal;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "INVALID_PRIVACY_CONFIGURATION"
    )
      throw new Error("INVALID_TRANSFER_CONFIGURATION");
    throw error;
  }
  const privacy = config.privacyJournal;
  const spool = config.portability?.spoolPath;
  if (
    !privacy ||
    !spool ||
    journal.originId !== privacy.originId ||
    (config.runtimeOriginId !== undefined &&
      config.runtimeOriginId !== journal.originId)
  )
    throw new Error("INVALID_TRANSFER_CONFIGURATION");
  const occupied = [
    privacy.directory,
    privacy.backupDirectory,
    resolve(config.storagePath),
    resolve(spool),
  ];
  for (const directory of [journal.directory, journal.backupDirectory]) {
    for (const other of occupied) {
      if (nests(directory, other) || nests(other, directory))
        throw new Error("INVALID_TRANSFER_CONFIGURATION");
    }
  }
  return journal;
}

const DEFAULT_PORTABILITY_SPOOL = ".data/portability-spool";

export type PortabilitySpoolResolution = {
  spoolPath?: string;
  storagePath: string;
  journalDirectory?: string;
  journalBackupDirectory?: string;
  baseDir?: string;
};

function invalidPortability(): never {
  throw new Error("INVALID_PORTABILITY_CONFIGURATION");
}

function rejectsTmp(value: string, resolved: string): void {
  if (
    value === "/tmp" ||
    value.startsWith("/tmp/") ||
    resolved === "/tmp" ||
    resolved.startsWith("/tmp/")
  )
    invalidPortability();
}

function assertPrivateDirectory(info: {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  mode: number;
}): void {
  if (info.isSymbolicLink() || !info.isDirectory()) invalidPortability();
  if ((info.mode & 0o077) !== 0) invalidPortability();
}

function readParent(parent: string, createIfMissing: boolean) {
  try {
    return lstatSync(parent);
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT" || !createIfMissing)
      invalidPortability();
  }
  try {
    mkdirSync(parent, { mode: 0o700 });
  } catch (mkdirError) {
    if ((mkdirError as { code?: string }).code !== "EEXIST")
      invalidPortability();
  }
  try {
    return lstatSync(parent);
  } catch {
    invalidPortability();
  }
}

function ensurePrivateParent(parent: string, createIfMissing: boolean): void {
  assertPrivateDirectory(readParent(parent, createIfMissing));
}

/**
 * Canonical absolute spool directory. Explicit `PORTABILITY_SPOOL_PATH` must
 * already be absolute. The dedicated default is `<baseDir>/.data/portability-spool`.
 * Only that default may create its own `.data` parent, mode 0700, and only when
 * that one directory is missing. An existing parent is never chmodded.
 */
export function resolvePortabilitySpoolPath(
  input: PortabilitySpoolResolution,
): string {
  const baseDir = resolve(input.baseDir ?? process.cwd());
  const dedicated = resolve(baseDir, DEFAULT_PORTABILITY_SPOOL);
  let spoolPath: string;
  if (input.spoolPath === undefined) {
    spoolPath = dedicated;
  } else {
    if (typeof input.spoolPath !== "string" || input.spoolPath.length === 0)
      invalidPortability();
    if (input.spoolPath.includes("\0") || !isAbsolute(input.spoolPath))
      invalidPortability();
    spoolPath = resolve(input.spoolPath);
    rejectsTmp(input.spoolPath, spoolPath);
  }
  rejectsTmp(spoolPath, spoolPath);
  const storage = resolve(baseDir, input.storagePath);
  const locals = [
    storage,
    input.journalDirectory ? resolve(input.journalDirectory) : undefined,
    input.journalBackupDirectory
      ? resolve(input.journalBackupDirectory)
      : undefined,
  ].filter((item): item is string => Boolean(item));
  for (const other of locals) {
    if (nests(spoolPath, other) || nests(other, spoolPath))
      invalidPortability();
  }
  ensurePrivateParent(dirname(spoolPath), spoolPath === dedicated);
  return spoolPath;
}

export function parsePortabilityTemporaryBudget(value?: string): string {
  if (value === undefined) return "10737418240";
  const match = /^[1-9][0-9]*$/.exec(value);
  if (
    !match ||
    match[0] !== value ||
    value.length > 19 ||
    BigInt(value) > 9223372036854775807n
  )
    throw new Error("INVALID_PORTABILITY_CONFIGURATION");
  return value;
}

export type AppConfig = Static<typeof ConfigSchema>;
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const required = (key: string) => {
    const v = env[key];
    if (!v) throw new Error(`Missing required configuration: ${key}`);
    return v;
  };
  const config: AppConfig = {
    telegram:
      env.TELEGRAM_BOT_TOKEN &&
      env.TELEGRAM_BOT_USERNAME &&
      env.TELEGRAM_WEBHOOK_SECRET
        ? {
            botToken: env.TELEGRAM_BOT_TOKEN,
            botUsername: env.TELEGRAM_BOT_USERNAME,
            webhookSecret: env.TELEGRAM_WEBHOOK_SECRET,
          }
        : undefined,
    saasCLIProfiles: readSaaSProfiles(env.CLI_SAAS_PROFILES_FILE),
    cliProfiles: (["codex", "grok"] as const).flatMap((kind) => {
      const prefix = `CLI_${kind.toUpperCase()}`;
      const authFile = env[`${prefix}_AUTH_FILE`];
      return authFile
        ? [
            {
              kind,
              authFile,
              binary: required(`${prefix}_BINARY`),
              model: env[`${prefix}_MODEL`],
            },
          ]
        : [];
    }),
    mode: env.APP_MODE === "saas" ? "saas" : "selfhosted",
    publicUrl: required("PUBLIC_URL"),
    portabilityTemporaryBudgetBytes: parsePortabilityTemporaryBudget(
      env.PORTABILITY_TEMPORARY_BUDGET_BYTES,
    ),
    widgetUrl: env.WIDGET_URL ?? required("PUBLIC_URL"),
    migrationUrl: env.MIGRATION_DATABASE_URL ?? "",
    tenantUrl: required("DATABASE_URL"),
    authUrl: required("AUTH_DATABASE_URL"),
    jobUrl: required("JOB_DATABASE_URL"),
    realtimeUrl: required("REALTIME_DATABASE_URL"),
    authSecret: required("AUTH_SECRET"),
    masterKey: required("CREDENTIAL_MASTER_KEY"),
    hashingKey: required("SESSION_HASH_KEY"),
    setupToken: required("SETUP_TOKEN"),
    operationsStatePath: env.OPERATIONS_STATE_PATH || undefined,
    storagePath: env.STORAGE_PATH ?? ".data/files",
    storageS3: env.S3_BUCKET
      ? {
          bucket: env.S3_BUCKET,
          region: env.S3_REGION ?? "us-east-1",
          endpoint: env.S3_ENDPOINT,
          accessKeyId: env.S3_ACCESS_KEY_ID,
          secretAccessKey: env.S3_SECRET_ACCESS_KEY,
          forcePathStyle: env.S3_FORCE_PATH_STYLE === "true",
        }
      : undefined,
    port: Number(env.PORT ?? 4000),
    log: env.LOG_LEVEL !== "silent",
    signup: env.APP_MODE === "saas",
    trustedProxyCidrs: env.TRUSTED_PROXY_CIDRS
      ? env.TRUSTED_PROXY_CIDRS.split(",").map((value) => value.trim())
      : [],
    smtpUrl: env.SMTP_URL,
    fromEmail: env.FROM_EMAIL ?? "OpenSiteChat <noreply@localhost>",
    pushVapid:
      env.VAPID_SUBJECT && env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY
        ? {
            subject: env.VAPID_SUBJECT,
            publicKey: env.VAPID_PUBLIC_KEY,
            privateKey: env.VAPID_PRIVATE_KEY,
          }
        : undefined,
  };
  const privacy = privacySettings(env, config.storagePath);
  config.privacyJournal = privacy.journal;
  config.runtimeOriginId = privacy.runtimeOriginId;
  config.portability = {
    spoolPath: resolvePortabilitySpoolPath({
      spoolPath: env.PORTABILITY_SPOOL_PATH,
      storagePath: config.storagePath,
      journalDirectory: privacy.journal?.directory,
      journalBackupDirectory: privacy.journal?.backupDirectory,
    }),
  };
  config.transferJournal = transferSettings(env, config);
  if (
    [
      env.TELEGRAM_BOT_TOKEN,
      env.TELEGRAM_BOT_USERNAME,
      env.TELEGRAM_WEBHOOK_SECRET,
    ].some(Boolean) &&
    !config.telegram
  )
    throw new Error("INVALID_TELEGRAM_CONFIGURATION");
  if (
    [env.VAPID_SUBJECT, env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY].some(
      Boolean,
    )
  ) {
    if (!config.pushVapid)
      throw new Error(
        "VAPID configuration must include subject, public and private keys",
      );
    try {
      const { subject, publicKey, privateKey } = config.pushVapid;
      const url = new URL(subject);
      if (
        !["mailto:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        subject.length > 2048 ||
        (url.protocol === "mailto:" &&
          (!url.pathname.includes("@") || url.search || url.hash))
      )
        throw new Error();
      if (
        !/^[A-Za-z0-9_-]{87}$/.test(publicKey) ||
        !/^[A-Za-z0-9_-]{43}$/.test(privateKey)
      )
        throw new Error();
      const curve = createECDH("prime256v1");
      curve.setPrivateKey(Buffer.from(privateKey, "base64url"));
      const publicBytes = Buffer.from(publicKey, "base64url");
      if (!timingSafeEqual(curve.getPublicKey(), publicBytes))
        throw new Error();
    } catch {
      throw new Error("Invalid VAPID subject or key pair");
    }
  }
  // URL validation is explicit; TypeBox format registries vary between runtimes.
  if (config.storageS3) {
    if (
      Boolean(config.storageS3.accessKeyId) !==
      Boolean(config.storageS3.secretAccessKey)
    )
      throw new Error("S3 credentials must be configured together");
    if (config.storageS3.endpoint) {
      const u = new URL(config.storageS3.endpoint);
      if (
        !["http:", "https:"].includes(u.protocol) ||
        u.username ||
        u.password ||
        u.search ||
        u.hash
      )
        throw new Error("Invalid S3 endpoint");
    }
  }
  for (const url of [config.publicUrl, config.widgetUrl]) {
    const u = new URL(url);
    if (!["https:", "http:"].includes(u.protocol) || u.username || u.password)
      throw new Error("Invalid public URL");
  }
  if (!Value.Check(Type.Omit(ConfigSchema, ["publicUrl", "widgetUrl"]), config))
    throw new Error("Invalid configuration shape");
  return config;
}
