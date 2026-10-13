import { expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { watch, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createInstallation,
  DockerRuntime,
  readInstallation,
} from "../../scripts/operations/runtime.js";
import { runPrivateCommand } from "../../scripts/operations/postgres.js";
it("actually terminates a hanging owned health child at its requested seven-second bound", async () => {
  const parent = await mkdtemp("/var/tmp/osc-runtime-deadline-"),
    directory = join(parent, "install"),
    finished = join(parent, "child-finished"),
    abort = new AbortController();
  const script = `import{writeFileSync}from'node:fs';process.on('SIGTERM',()=>{writeFileSync(${JSON.stringify(finished)},'finished');process.exit(0);});setInterval(()=>{},10000);`;
  let watcher: ReturnType<typeof watch> | undefined;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  try {
    const installation = await createInstallation(directory, {
      appOwned: false,
      image: `sha256:${"a".repeat(64)}`,
      publicUrl: "https://deadline.example.test",
      templateDirectory: fileURLToPath(
        new URL("../../deploy/compose", import.meta.url),
      ),
    });
    const { env } = await readInstallation(directory);
    watcher = watch(parent, () => {
      if (existsSync(finished)) abort.abort();
    });
    fallback = setTimeout(() => abort.abort(), 8000);
    const started = Date.now();
    const runtime = new DockerRuntime(
      directory,
      installation,
      env,
      async (_command, _args, options) =>
        runPrivateCommand(
          process.execPath,
          ["--input-type=module", "-e", script],
          options,
        ),
    );
    await expect(runtime.verifyHealth(abort.signal)).rejects.toMatchObject({
      code: "COMMAND_FAILED",
    });
    expect(existsSync(finished)).toBe(true);
    expect(Date.now() - started).toBeLessThan(7700);
  } finally {
    if (fallback) clearTimeout(fallback);
    watcher?.close();
    abort.abort();
    await rm(parent, { recursive: true, force: true });
  }
}, 12000);
