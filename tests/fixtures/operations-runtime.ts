// Private IPC-only crash fixture; no test instrumentation in production operations.
import { writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { backupInstallation } from "../../scripts/operations.js";
import { PostgresOperations } from "../../scripts/operations/postgres.js";
import { OperationError } from "../../scripts/operations/archive.js";
process.umask(0o077);
process.once("message", async (raw: unknown) => {
  const { directory, output, url } = raw as {
    directory: string;
    output: string;
    url: string;
  };
  const abort = new AbortController();
  process.on("SIGTERM", () => abort.abort());
  const runtime = {
    async assertOwned() {},
    async runningServices() {
      return ["api", "worker"];
    },
    async stopWriters() {},
    async startServices() {
      throw new Error("Interrupted snapshot must never restart writers");
    },
    async migrate() {},
    async verifyHealth() {},
    async database() {
      return new PostgresOperations(url, async (_tool, _args, options) => {
        await writeFile(options.output!, "PGDMP-private-partial", {
          mode: 0o600,
        });
        process.send?.({ stage: dirname(options.output!) });
        await new Promise<void>((_resolve, reject) => {
          options.signal?.addEventListener(
            "abort",
            () => reject(new OperationError("COMMAND_FAILED")),
            { once: true },
          );
        });
        return "";
      });
    },
  };
  try {
    await backupInstallation(directory, output, {
      runtime,
      signal: abort.signal,
    });
    process.send?.({ code: "UNEXPECTED_SUCCESS" });
  } catch (e) {
    process.send?.({ code: e instanceof OperationError ? e.code : "FAILED" });
  } finally {
    process.disconnect?.();
  }
});
