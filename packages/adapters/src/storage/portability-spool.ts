import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { LocalStorage } from "./local.js";
import {
  validateStorageKey,
  type StorageOptions,
  type StoragePort,
} from "../../../domain/src/ports/storage.js";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SPOOL_KEY = new RegExp(`^portability-spool/${UUID}/${UUID}$`);
const RESERVED = "portability-spool";

function spoolKeyOrThrow(key: string): string {
  if (typeof key !== "string" || key.includes("\\") || key.includes("\0"))
    throw new Error("SPOOL_KEY_REJECTED");
  if (!SPOOL_KEY.test(key)) throw new Error("SPOOL_KEY_REJECTED");
  return key;
}

function reservedNamespace(key: string): boolean {
  return key === RESERVED || key.startsWith(`${RESERVED}/`);
}

function publicError(error: unknown): Error {
  if (error instanceof Error && error.name === "AbortError") return error;
  if (error instanceof Error && error.message === "Invalid storage key")
    return error;
  if (
    error instanceof Error &&
    (error.message === "SPOOL_KEY_REJECTED" ||
      error.message === "SPOOL_ROOT_INVALID" ||
      error.message === "SPOOL_ROOT_SYMLINK" ||
      error.message === "SPOOL_PATH_REJECTED" ||
      error.message === "SPOOL_NOT_FOUND" ||
      error.message === "SPOOL_IO_FAILED")
  )
    return error;
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : "";
  if (code === "ENOENT") return new Error("SPOOL_NOT_FOUND");
  if (
    code === "ELOOP" ||
    code === "ENOTDIR" ||
    code === "EISDIR" ||
    code === "EINVAL"
  )
    return new Error("SPOOL_PATH_REJECTED");
  if (
    error instanceof Error &&
    (error.message === "Invalid storage directory" ||
      error.message === "Invalid storage object")
  )
    return new Error("SPOOL_PATH_REJECTED");
  return new Error("SPOOL_IO_FAILED");
}

/**
 * Private portability object spool.
 *
 * `root` is an operator absolute path. The composition root resolves the
 * runtime default `<app>/.data/portability-spool` (never `/tmp`) and rejects a
 * root that is the same as, inside, or a parent of the journal or local
 * attachment upload directory before calling this constructor.
 *
 * Inherited LocalStorage realpath() follows a root symlink and rename()
 * follows intermediate directories. preflight is a bounded lstat/mkdir check
 * immediately around delegation, not an atomic guard. See SPOOL-REVIEW.md.
 */
export class PortabilitySpoolStorage implements StoragePort {
  private root: string;
  private files: LocalStorage;
  constructor(options: { root: string }) {
    if (typeof options?.root !== "string" || options.root.includes("\0"))
      throw new Error("SPOOL_ROOT_INVALID");
    if (!isAbsolute(options.root)) throw new Error("SPOOL_ROOT_INVALID");
    this.root = resolve(options.root);
    this.files = new LocalStorage(this.root);
  }
  private async preflight(options?: StorageOptions): Promise<void> {
    options?.signal?.throwIfAborted();
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(this.root);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "ENOENT") throw new Error("SPOOL_ROOT_INVALID");
      try {
        await mkdir(this.root, { mode: 0o700 });
      } catch (mkdirError) {
        const mkdirCode = (mkdirError as { code?: string }).code;
        if (mkdirCode !== "EEXIST") throw new Error("SPOOL_ROOT_INVALID");
      }
      try {
        info = await lstat(this.root);
      } catch {
        throw new Error("SPOOL_ROOT_INVALID");
      }
    }
    this.assertPrivateRoot(info);
    options?.signal?.throwIfAborted();
  }
  private assertPrivateRoot(info: {
    isSymbolicLink(): boolean;
    isDirectory(): boolean;
    mode: number;
  }): void {
    if (info.isSymbolicLink()) throw new Error("SPOOL_ROOT_SYMLINK");
    if (!info.isDirectory()) throw new Error("SPOOL_ROOT_INVALID");
    if ((info.mode & 0o077) !== 0) throw new Error("SPOOL_ROOT_INVALID");
  }
  private async assertRootStillDirectory(): Promise<void> {
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(this.root);
    } catch {
      throw new Error("SPOOL_ROOT_INVALID");
    }
    this.assertPrivateRoot(info);
  }
  private async rejectPlantedLinks(
    key: string,
    purpose: "read" | "write" | "delete",
  ): Promise<void> {
    const parts = key.split("/");
    let directory = this.root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const part = parts[i];
      if (!part || part === "." || part === "..")
        throw new Error("SPOOL_KEY_REJECTED");
      const next = join(directory, part);
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(next);
      } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") {
          if (purpose === "read") throw new Error("SPOOL_NOT_FOUND");
          return;
        }
        throw publicError(error);
      }
      if (info.isSymbolicLink() || !info.isDirectory())
        throw new Error("SPOOL_PATH_REJECTED");
      const rel = relative(this.root, next);
      if (rel.startsWith("..") || isAbsolute(rel))
        throw new Error("SPOOL_PATH_REJECTED");
      directory = next;
    }
    const filePath = join(directory, parts[parts.length - 1] ?? "");
    let fileInfo: Awaited<ReturnType<typeof lstat>>;
    try {
      fileInfo = await lstat(filePath);
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") {
        if (purpose === "read") throw new Error("SPOOL_NOT_FOUND");
        return;
      }
      throw publicError(error);
    }
    if (fileInfo.isSymbolicLink()) throw new Error("SPOOL_PATH_REJECTED");
    if (purpose !== "write" && !fileInfo.isFile())
      throw new Error("SPOOL_PATH_REJECTED");
    if (purpose === "write" && !fileInfo.isFile())
      throw new Error("SPOOL_PATH_REJECTED");
  }
  async pathForRead(key: string, options?: StorageOptions): Promise<string> {
    const safe = spoolKeyOrThrow(key);
    await this.preflight(options);
    await this.rejectPlantedLinks(safe, "read");
    const filePath = join(this.root, ...safe.split("/"));
    const rel = relative(this.root, filePath);
    if (rel.startsWith("..") || isAbsolute(rel))
      throw new Error("SPOOL_PATH_REJECTED");
    const handle = await open(
      filePath,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    ).catch((error: unknown) => {
      throw publicError(error);
    });
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error("SPOOL_PATH_REJECTED");
    } finally {
      await handle.close();
    }
    await this.assertRootStillDirectory();
    options?.signal?.throwIfAborted();
    return filePath;
  }
  async put(
    key: string,
    bytes: Uint8Array,
    contentType: string,
    options?: StorageOptions,
  ): Promise<void> {
    const safe = spoolKeyOrThrow(key);
    await this.preflight(options);
    await this.rejectPlantedLinks(safe, "write");
    try {
      await this.files.put(safe, bytes, contentType, options);
    } catch (error) {
      throw publicError(error);
    }
    await this.assertRootStillDirectory();
    options?.signal?.throwIfAborted();
  }
  async putStream(
    key: string,
    stream: ReadableStream<Uint8Array>,
    contentType: string,
    options?: StorageOptions,
  ): Promise<void> {
    const safe = spoolKeyOrThrow(key);
    await this.preflight(options);
    await this.rejectPlantedLinks(safe, "write");
    try {
      await this.files.putStream(safe, stream, contentType, options);
    } catch (error) {
      throw publicError(error);
    }
    await this.assertRootStillDirectory();
    options?.signal?.throwIfAborted();
  }
  async open(
    key: string,
    options?: StorageOptions,
  ): Promise<ReadableStream<Uint8Array>> {
    const safe = spoolKeyOrThrow(key);
    await this.preflight(options);
    await this.rejectPlantedLinks(safe, "read");
    let stream: ReadableStream<Uint8Array> | undefined;
    try {
      stream = await this.files.open(safe, options);
      options?.signal?.throwIfAborted();
      await this.assertRootStillDirectory();
      options?.signal?.throwIfAborted();
      const opened = stream;
      stream = undefined;
      return opened;
    } catch (error) {
      await stream?.cancel(error).catch(() => {});
      throw publicError(error);
    }
  }
  async delete(key: string, options?: StorageOptions): Promise<void> {
    const safe = spoolKeyOrThrow(key);
    await this.preflight(options);
    await this.rejectPlantedLinks(safe, "delete");
    try {
      await this.files.delete(safe, options);
    } catch (error) {
      throw publicError(error);
    }
    await this.assertRootStillDirectory();
    options?.signal?.throwIfAborted();
  }
}

/**
 * Routes the reserved portability spool namespace to `spool` and every other
 * valid storage key to `primary`. No database and no authority flag: the
 * domain must persist writer, quota, and cleanup rows before the first write.
 * Classify attachment writer kind from `primary`, not from this wrapper.
 * `pathForRead` stays on the spool and must not be returned over HTTP.
 */
export class CompositeStoragePort implements StoragePort {
  readonly primary: StoragePort;
  readonly spool: PortabilitySpoolStorage;
  constructor(options: {
    primary: StoragePort;
    spool: PortabilitySpoolStorage;
  }) {
    this.primary = options.primary;
    this.spool = options.spool;
  }
  private select(key: string): StoragePort {
    if (typeof key === "string" && reservedNamespace(key)) {
      spoolKeyOrThrow(key);
      return this.spool;
    }
    validateStorageKey(key);
    return this.primary;
  }
  async put(
    key: string,
    bytes: Uint8Array,
    contentType: string,
    options?: StorageOptions,
  ): Promise<void> {
    await this.select(key).put(key, bytes, contentType, options);
    options?.signal?.throwIfAborted();
  }
  async putStream(
    key: string,
    stream: ReadableStream<Uint8Array>,
    contentType: string,
    options?: StorageOptions,
  ): Promise<void> {
    await this.select(key).putStream(key, stream, contentType, options);
    options?.signal?.throwIfAborted();
  }
  async open(
    key: string,
    options?: StorageOptions,
  ): Promise<ReadableStream<Uint8Array>> {
    let stream: ReadableStream<Uint8Array> | undefined;
    try {
      stream = await this.select(key).open(key, options);
      options?.signal?.throwIfAborted();
      const opened = stream;
      stream = undefined;
      return opened;
    } catch (error) {
      await stream?.cancel(error).catch(() => {});
      throw error;
    }
  }
  async delete(key: string, options?: StorageOptions): Promise<void> {
    await this.select(key).delete(key, options);
    options?.signal?.throwIfAborted();
  }
}
