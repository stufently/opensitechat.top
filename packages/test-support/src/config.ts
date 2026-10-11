import type { AppConfig } from "../../contracts/src/config.js";
export function testConfig(): AppConfig {
  const base = "127.0.0.1:55437/opensitechat_test";
  return {
    mode: "selfhosted",
    publicUrl: "http://localhost:4000",
    widgetUrl: "http://localhost:4000",
    migrationUrl: `postgresql://postgres:opensitechat-test-password@${base}`,
    tenantUrl: `postgresql://osc_tenant:tenant-test-password@${base}`,
    authUrl: `postgresql://osc_auth:auth-test-password@${base}`,
    jobUrl: `postgresql://osc_job:job-test-password@${base}`,
    realtimeUrl: `postgresql://osc_realtime:realtime-test-password@${base}`,
    authSecret: "test-auth-secret-do-not-use-in-production-1234",
    masterKey: "a".repeat(64),
    hashingKey: "test-hashing-secret-do-not-use-production-1234",
    setupToken: "test-setup-token-do-not-use-production-1234",
    storagePath: ".data/test-files",
    port: 4000,
    log: false,
    signup: false,
    fromEmail: "test@localhost",
  };
}
