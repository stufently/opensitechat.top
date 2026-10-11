import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
export const privateDir = "/var/tmp/osc-load-private";
export function createConfig() {
  const password = readFileSync(
    `${privateDir}/postgres-password`,
    "utf8",
  ).trim();
  const url = (role, secret) =>
    `postgresql://${role}:${secret}@127.0.0.1:5432/osc_load`;
  const config = {
    mode: "selfhosted",
    publicUrl: "http://127.0.0.1:4000",
    widgetUrl: "http://127.0.0.1:4000",
    migrationUrl: url("postgres", password),
    tenantUrl: url("osc_tenant", randomBytes(24).toString("hex")),
    authUrl: url("osc_auth", randomBytes(24).toString("hex")),
    jobUrl: url("osc_job", randomBytes(24).toString("hex")),
    realtimeUrl: url("osc_realtime", randomBytes(24).toString("hex")),
    authSecret: randomBytes(32).toString("hex"),
    masterKey: randomBytes(32).toString("hex"),
    hashingKey: randomBytes(32).toString("hex"),
    setupToken: randomBytes(32).toString("hex"),
    storagePath: "/var/tmp/osc-load-private/files",
    port: 4000,
    log: false,
    signup: false,
    fromEmail: "disabled@localhost",
  };
  writeFileSync(`${privateDir}/config.json`, JSON.stringify(config), {
    mode: 0o600,
  });
  return config;
}
export function config() {
  return JSON.parse(readFileSync(`${privateDir}/config.json`, "utf8"));
}
