import { expect, test } from "vitest";
import { build } from "esbuild";
import { mkdtemp, rm, symlink, copyFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
test("bundled API and worker can import schema readiness without executing the migration command", async () => {
  const directory = await mkdtemp("/var/tmp/osc-entrypoints-");
  try {
    await symlink(
      resolve("node_modules"),
      join(directory, "node_modules"),
      "dir",
    );
    const api = join(directory, "api.mjs");
    await build({
      stdin: {
        contents:
          "import { schemaReady } from './packages/db/src/migrate.ts'; console.log(typeof schemaReady);",
        resolveDir: process.cwd(),
      },
      outfile: api,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      target: "node24",
      logLevel: "silent",
    });
    for (const filename of [
      "api.mjs",
      "worker.mjs",
      "setup.mjs",
      "operations.mjs",
    ]) {
      const path = join(directory, filename);
      if (path !== api) await copyFile(api, path);
      const child = spawnSync(process.execPath, [path], {
        env: { TMPDIR: "/var/tmp" },
        encoding: "utf8",
        timeout: 10000,
      });
      expect({ status: child.status, stderr: child.stderr }).toEqual({
        status: 0,
        stderr: "",
      });
      expect(child.stdout.trim()).toBe("function");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
