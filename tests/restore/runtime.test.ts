import { expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { watch, existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DockerRuntime } from "../../scripts/operations/runtime.js";
import { runPrivateCommand } from "../../scripts/operations/postgres.js";
it("actually terminates a hanging owned health child at its requested seven-second bound", async () => {
  const root = await mkdtemp("/var/tmp/osc-runtime-deadline-"),
    finished = join(root, "child-finished"),
    abort = new AbortController();
  const script = `import{writeFileSync}from'node:fs';process.on('SIGTERM',()=>{writeFileSync(${JSON.stringify(finished)},'finished');process.exit(0);});setInterval(()=>{},10000);`;
  const watcher = watch(root, () => {
    if (existsSync(finished)) abort.abort();
  });
  const fallback = setTimeout(() => abort.abort(), 8000),
    started = Date.now();
  try {
    const runtime = new DockerRuntime(
      root,
      {
        schema_version: 1,
        installation_id: randomUUID(),
        project: `osc-test-${randomUUID().slice(0, 8)}`,
        image: `sha256:${"a".repeat(64)}`,
        public_url: "https://deadline.example.test",
        storage: "local",
        created_at: new Date().toISOString(),
      },
      {},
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
    clearTimeout(fallback);
    watcher.close();
    abort.abort();
    await rm(root, { recursive: true, force: true });
  }
}, 12000);
