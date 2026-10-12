import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { createECDH, timingSafeEqual } from "node:crypto";
import { constants, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { isAbsolute } from "node:path";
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
  port: Type.Integer({ minimum: 1, maximum: 65535 }),
  log: Type.Boolean(),
  signup: Type.Boolean(),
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
