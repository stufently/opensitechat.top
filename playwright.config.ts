import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 30000,
  use: {
    baseURL: "http://localhost:6432",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    {name:"firefox",use:{browserName:"firefox",launchOptions:{executablePath:process.env.OSC_FIREFOX_EXECUTABLE}}},
    { name: "webkit", use: { browserName: "webkit", launchOptions: {
      executablePath: process.env.OSC_WEBKIT_EXECUTABLE,
    } } },
  ],
  webServer: {
    command: "pnpm exec tsx tests/e2e/server.ts",
    url: "http://localhost:6432/test/fixtures-ready",
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM", timeout: 15000 },
    timeout: 30000,
    env: { TMPDIR: "/var/tmp" },
  },
});
