import { readdir, stat } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
process.once("message", async (message: { root: string; key: string }) => {
  const pending = join(message.root, dirname(message.key)),
    prefix = `${basename(message.key)}.`;
  const writing = new LocalStorage(message.root).putStream(
    message.key,
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4096));
      },
      pull() {
        return new Promise(() => {});
      },
    }),
    "image/png",
  );
  void writing.catch(() => process.exit(1));
  for (let i = 0; i < 1000; i++) {
    const names = await readdir(pending).catch(() => []);
    for (const name of names)
      if (
        name.startsWith(prefix) &&
        name.endsWith(".pending") &&
        (await stat(join(pending, name))).size === 4096
      ) {
        process.send?.({ written: true });
        return;
      }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  process.send?.({ written: false });
});
