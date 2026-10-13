import { build } from "esbuild";
import { existsSync } from "node:fs";
await build({
  entryPoints: {
    api: "apps/api/src/main.ts",
    worker: "apps/worker/src/main.ts",
    migrate: "packages/db/src/migrate.ts",
    setup: "apps/api/src/cli/setup.ts",
    "privacy-operations": "apps/api/src/cli/privacy-operations.ts",
    ...(existsSync("scripts/operations.ts")
      ? { operations: "scripts/operations.ts" }
      : {}),
  },
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  packages: "external",
  sourcemap: true,
});
if (existsSync("apps/dashboard/index.html")) {
  const { build: viteBuild } = await import("vite");
  await viteBuild({ configFile: "apps/dashboard/vite.config.ts" });
}
if (existsSync("apps/widget/index.html")) {
  const { build: viteBuild } = await import("vite");
  await viteBuild({ configFile: "apps/widget/vite.config.ts" });
  await build({
    entryPoints: ["apps/widget/src/loader/index.ts"],
    outfile: "dist/widget/loader.js",
    bundle: true,
    minify: true,
    platform: "browser",
    target: "es2020",
    format: "iife",
  });
}
