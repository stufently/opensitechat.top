import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
export const ConfigSchema = Type.Object({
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
  storagePath: Type.String(),
  port: Type.Integer({ minimum: 1, maximum: 65535 }),
  log: Type.Boolean(),
  signup: Type.Boolean(),
  smtpUrl: Type.Optional(Type.String()),
  fromEmail: Type.String(),
});
export type AppConfig = Static<typeof ConfigSchema>;
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const required = (key: string) => {
    const v = env[key];
    if (!v) throw new Error(`Missing required configuration: ${key}`);
    return v;
  };
  const config: AppConfig = {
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
    storagePath: env.STORAGE_PATH ?? ".data/files",
    port: Number(env.PORT ?? 4000),
    log: env.LOG_LEVEL !== "silent",
    signup: env.APP_MODE === "saas",
    smtpUrl: env.SMTP_URL,
    fromEmail: env.FROM_EMAIL ?? "OpenSiteChat <noreply@localhost>",
  };
  // URL validation is explicit; TypeBox format registries vary between runtimes.
  for (const url of [config.publicUrl, config.widgetUrl]) {
    const u = new URL(url);
    if (!["https:", "http:"].includes(u.protocol) || u.username || u.password)
      throw new Error("Invalid public URL");
  }
  if (!Value.Check(Type.Omit(ConfigSchema, ["publicUrl", "widgetUrl"]), config))
    throw new Error("Invalid configuration shape");
  return config;
}
