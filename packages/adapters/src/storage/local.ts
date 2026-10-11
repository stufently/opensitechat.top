import { constants } from "node:fs";
import {
  mkdir,
  lstat,
  open,
  rename,
  unlink,
  realpath,
  readdir,
} from "node:fs/promises";
import { resolve, join, dirname, basename } from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import {
  type StoragePort,
  type StorageOptions,
  validateStorageKey,
} from "../../../domain/src/ports/storage.js";
export class LocalStorage implements StoragePort {
  constructor(private root: string) {}
  private async path(key: string, create = false) {
    const parts = validateStorageKey(key).split("/");
    await mkdir(resolve(this.root), { recursive: true, mode: 0o700 });
    let directory = await realpath(resolve(this.root));
    for (const part of parts.slice(0, -1)) {
      directory = join(directory, part);
      if (create)
        await mkdir(directory, { mode: 0o700 }).catch((error) => {
          if (error.code !== "EEXIST") throw error;
        });
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error("Invalid storage directory");
    }
    return join(directory, parts.at(-1)!);
  }
  async put(
    key: string,
    bytes: Uint8Array,
    mime: string,
    options?: StorageOptions,
  ) {
    return this.putStream(
      key,
      new ReadableStream({
        start(c) {
          c.enqueue(bytes);
          c.close();
        },
      }),
      mime,
      options,
    );
  }
  async putStream(
    key: string,
    stream: ReadableStream<Uint8Array>,
    _mime: string,
    options?: StorageOptions,
  ) {
    options?.signal?.throwIfAborted();
    const path = await this.path(key, true),
      temporary = `${path}.${randomUUID()}.pending`;
    const file = await open(
      temporary,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600,
    );
    const reader = stream.getReader();
    const onAbort = () => {
      void reader.cancel(options?.signal?.reason).catch(() => {});
    };
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (true) {
        options?.signal?.throwIfAborted();
        const part = await reader.read();
        options?.signal?.throwIfAborted();
        if (part.done) break;
        let position = 0;
        while (position < part.value.byteLength) {
          const result = await file.write(
            part.value,
            position,
            part.value.byteLength - position,
          );
          position += result.bytesWritten;
        }
      }
      await file.sync();
      await file.close();
      options?.signal?.throwIfAborted();
      await rename(temporary, path);
      await this.syncDirectory(dirname(path));
    } catch (error) {
      await reader.cancel(error).catch(() => {});
      await file.close().catch(() => {});
      await unlink(temporary).catch(() => {});
      throw error;
    } finally {
      options?.signal?.removeEventListener("abort", onAbort);
      reader.releaseLock();
    }
  }
  async open(
    key: string,
    options?: StorageOptions,
  ): Promise<ReadableStream<Uint8Array>> {
    options?.signal?.throwIfAborted();
    const file = await open(
      await this.path(key),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    if (!(await file.stat()).isFile()) {
      await file.close();
      throw new Error("Invalid storage object");
    }
    return Readable.toWeb(
      file.createReadStream({ autoClose: true, signal: options?.signal }),
    ) as ReadableStream<Uint8Array>;
  }
  private async syncDirectory(path: string) {
    const directory = await open(
      path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
  async delete(key: string, options?: StorageOptions) {
    options?.signal?.throwIfAborted();
    let path: string;
    try {
      path = await this.path(key);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const directory = dirname(path),
      prefix = `${basename(path)}.`;
    // A process can die before rename; canonical key deletion also reclaims its exact UUID stages.
    const entries = await readdir(directory);
    for (const name of entries) {
      options?.signal?.throwIfAborted();
      if (
        name.startsWith(prefix) &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pending$/i.test(
          name.slice(prefix.length),
        )
      )
        await unlink(join(directory, name)).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
    }
    await unlink(path).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
    await this.syncDirectory(directory);
  }
}
