import { expect, test } from "vitest";
import webPush from "web-push";
import { loadConfig } from "../packages/contracts/src/config.js";
import { testConfig } from "../packages/test-support/src/config.js";
function env() {
  const c = testConfig();
  return {
    PUBLIC_URL: c.publicUrl,
    DATABASE_URL: c.tenantUrl,
    AUTH_DATABASE_URL: c.authUrl,
    JOB_DATABASE_URL: c.jobUrl,
    REALTIME_DATABASE_URL: c.realtimeUrl,
    AUTH_SECRET: c.authSecret,
    CREDENTIAL_MASTER_KEY: c.masterKey,
    SESSION_HASH_KEY: c.hashingKey,
    SETUP_TOKEN: c.setupToken,
  };
}
test("partial or inconsistent VAPID configuration refuses startup; unconfigured push remains unavailable", () => {
  expect(() => loadConfig({ ...env(), VAPID_PUBLIC_KEY: "partial" })).toThrow(
    /VAPID/,
  );
  const keys = webPush.generateVAPIDKeys();
  expect(() =>
    loadConfig({
      ...env(),
      VAPID_SUBJECT: "mailto:support@example.test",
      VAPID_PUBLIC_KEY: keys.publicKey,
      VAPID_PRIVATE_KEY: webPush.generateVAPIDKeys().privateKey,
    }),
  ).toThrow(/VAPID/);
  expect((loadConfig(env()) as any).pushVapid).toBeUndefined();
});
test("configured matching VAPID keys are preserved for the private adapter", () => {
  const keys = webPush.generateVAPIDKeys();
  expect(
    (
      loadConfig({
        ...env(),
        VAPID_SUBJECT: "mailto:support@example.test",
        VAPID_PUBLIC_KEY: keys.publicKey,
        VAPID_PRIVATE_KEY: keys.privateKey,
      }) as any
    ).pushVapid,
  ).toEqual({ subject: "mailto:support@example.test", ...keys });
});
