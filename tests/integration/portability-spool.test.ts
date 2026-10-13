import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  CompositeStoragePort,
  PortabilitySpoolStorage,
} from "../../packages/adapters/src/storage/portability-spool.js";
import type {
  StorageOptions,
  StoragePort,
} from "../../packages/domain/src/ports/storage.js";

const owned: string[] = [];
let previousUmask = 0o022;

beforeEach(() => {
  previousUmask = process.umask(0o077);
});

afterEach(async () => {
  process.umask(previousUmask);
  while (owned.length > 0) {
    const dir = owned.pop();
    if (!dir?.startsWith("/var/tmp/portability-spool-test-")) continue;
    await rm(dir, { recursive: true, force: true });
  }
});

async function workspace(): Promise<string> {
  const dir = await mkdtemp("/var/tmp/portability-spool-test-");
  owned.push(dir);
  return dir;
}

function id(): string {
  return randomUUID().toLowerCase();
}

function key(): string {
  return `portability-spool/${id()}/${id()}`;
}

function bytes(value: Uint8Array): Uint8Array {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  return copy;
}

async function descriptorsOf(path: string): Promise<string[]> {
  const found: string[] = [];
  const fds = await readdir("/proc/self/fd");
  for (const fd of fds) {
    const target = await readlink(join("/proc/self/fd", fd)).catch(() => "");
    if (target === path) found.push(fd);
  }
  return found;
}

async function readAll(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    chunks.push(part.value);
    size += part.value.byteLength;
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

type Call = {
  method: string;
  key: string;
  signal: AbortSignal | undefined;
  contentType?: string;
};

function fakePrimary(behavior?: {
  onPut?: (options?: StorageOptions) => void;
}): StoragePort & { writerKind: "local"; calls: Call[] } {
  const calls: Call[] = [];
  return {
    writerKind: "local",
    calls,
    async put(storageKey, _payload, contentType, options) {
      calls.push({
        method: "put",
        key: storageKey,
        signal: options?.signal,
        contentType,
      });
      behavior?.onPut?.(options);
    },
    async putStream(storageKey, _stream, contentType, options) {
      calls.push({
        method: "putStream",
        key: storageKey,
        signal: options?.signal,
        contentType,
      });
      behavior?.onPut?.(options);
    },
    async open(storageKey, options) {
      calls.push({ method: "open", key: storageKey, signal: options?.signal });
      behavior?.onPut?.(options);
      return new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([7]));
          controller.close();
        },
      });
    },
    async delete(storageKey, options) {
      calls.push({
        method: "delete",
        key: storageKey,
        signal: options?.signal,
      });
      behavior?.onPut?.(options);
    },
  };
}

async function realPath(root: string, objectKey: string): Promise<string> {
  return join(root, ...objectKey.split("/"));
}

test("constructor rejects a relative root and creates 0700 only for a new directory", async () => {
  expect(
    () => new PortabilitySpoolStorage({ root: "data/portability-spool" }),
  ).toThrow("SPOOL_ROOT_INVALID");
  const parent = await workspace();
  const root = join(parent, "spool");
  const spool = new PortabilitySpoolStorage({ root });
  const objectKey = key();
  await spool.put(
    objectKey,
    new Uint8Array([1, 2, 3]),
    "application/octet-stream",
  );
  const info = await lstat(root);
  expect(info.isSymbolicLink()).toBe(false);
  expect(info.isDirectory()).toBe(true);
  expect(info.mode & 0o777).toBe(0o700);
});

test("existing 0755 root fails closed and is not chmodded", async () => {
  const parent = await workspace();
  const root = join(parent, "spool");
  await mkdir(root, { mode: 0o700 });
  await chmod(root, 0o755);
  const spool = new PortabilitySpoolStorage({ root });
  const objectKey = key();
  await expect(
    spool.put(objectKey, new Uint8Array([1]), "application/octet-stream"),
  ).rejects.toThrow("SPOOL_ROOT_INVALID");
  await expect(spool.open(objectKey)).rejects.toThrow("SPOOL_ROOT_INVALID");
  await expect(spool.pathForRead(objectKey)).rejects.toThrow(
    "SPOOL_ROOT_INVALID",
  );
  await expect(spool.delete(objectKey)).rejects.toThrow("SPOOL_ROOT_INVALID");
  expect((await lstat(root)).mode & 0o777).toBe(0o755);
  expect(await readdir(root)).toEqual([]);
});

test("existing 0700 root is accepted and left unchanged", async () => {
  const parent = await workspace();
  const root = join(parent, "spool");
  await mkdir(root, { mode: 0o700 });
  const before = await lstat(root);
  const spool = new PortabilitySpoolStorage({ root });
  const objectKey = key();
  const payload = new Uint8Array([1, 2]);
  await spool.put(objectKey, payload, "application/octet-stream");
  const after = await lstat(root);
  expect(after.mode & 0o777).toBe(0o700);
  expect(after.ino).toBe(before.ino);
  expect(await readAll(await spool.open(objectKey))).toEqual(payload);
  await chmod(root, 0o755);
  await expect(spool.open(objectKey)).rejects.toThrow("SPOOL_ROOT_INVALID");
  await expect(spool.pathForRead(objectKey)).rejects.toThrow(
    "SPOOL_ROOT_INVALID",
  );
  expect((await lstat(root)).mode & 0o777).toBe(0o755);
  expect(bytes(await readFile(await realPath(root, objectKey)))).toEqual(
    payload,
  );
});

test("put open putStream and pathForRead round-trip bytes under the root", async () => {
  const root = join(await workspace(), "spool");
  const spool = new PortabilitySpoolStorage({ root });
  const objectKey = key();
  const payload = new Uint8Array([9, 8, 7, 6]);
  await spool.put(objectKey, payload, "application/octet-stream");
  expect(await readAll(await spool.open(objectKey))).toEqual(payload);
  const located = await spool.pathForRead(objectKey);
  expect(located.startsWith(`${root}/`)).toBe(true);
  expect(bytes(await readFile(located))).toEqual(payload);
  const streamedKey = key();
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(new Uint8Array([1, 1]));
          return;
        }
        if (pulls === 2) {
          controller.enqueue(new Uint8Array([2, 2, 2]));
          controller.close();
        }
      },
    },
    { highWaterMark: 1 },
  );
  await spool.putStream(streamedKey, stream, "application/octet-stream");
  expect(pulls).toBe(2);
  expect(await readAll(await spool.open(streamedKey))).toEqual(
    new Uint8Array([1, 1, 2, 2, 2]),
  );
});

test("delete removes the object and only its exact uuid pending stages", async () => {
  const parent = await workspace();
  const root = join(parent, "spool");
  const spool = new PortabilitySpoolStorage({ root });
  const objectKey = key();
  await spool.put(objectKey, new Uint8Array([4]), "application/octet-stream");
  const filePath = await spool.pathForRead(objectKey);
  const pending = `${filePath}.aabbccdd-eeff-0011-2233-445566778899.pending`;
  const other = `${filePath}.not-pending`;
  const sibling = join(parent, "keep-me");
  await writeFile(pending, new Uint8Array([1]));
  await writeFile(other, new Uint8Array([2]));
  await writeFile(sibling, new Uint8Array([3]));
  await spool.delete(objectKey);
  await expect(lstat(filePath)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(pending)).rejects.toMatchObject({ code: "ENOENT" });
  expect(bytes(await readFile(other))).toEqual(new Uint8Array([2]));
  expect(bytes(await readFile(sibling))).toEqual(new Uint8Array([3]));
  await spool.delete(objectKey);
});

test("rejects wrong prefix, traversal, backslash, and non-lowercase uuid keys", async () => {
  const root = join(await workspace(), "spool");
  const spool = new PortabilitySpoolStorage({ root });
  const good = id();
  const samples = [
    `attachments/${good}/${good}`,
    `portability-spool/${good}`,
    `portability-spool/${good}/${good}/extra`,
    `portability-spool/../${good}`,
    `portability-spool/${good}/..`,
    `portability-spool\\${good}\\${good}`,
    `portability-spool/${good.toUpperCase()}/${good}`,
    `Portability-spool/${good}/${good}`,
    `portability-spool/${good}/${good}/`,
  ];
  for (const sample of samples) {
    await expect(
      spool.put(sample, new Uint8Array([1]), "application/octet-stream"),
    ).rejects.toThrow("SPOOL_KEY_REJECTED");
  }
  const info = await lstat(root).catch((error: NodeJS.ErrnoException) => error);
  if (!(info instanceof Error)) expect(await readdir(root)).toEqual([]);
});

test("rejects a symlink root, a symlink component, a symlink final file, and a non-directory root", async () => {
  const parent = await workspace();
  const realRoot = join(parent, "real");
  const linkedRoot = join(parent, "linked-root");
  await mkdir(realRoot, { mode: 0o700 });
  await symlink(realRoot, linkedRoot);
  const linked = new PortabilitySpoolStorage({ root: linkedRoot });
  await expect(
    linked.put(key(), new Uint8Array([1]), "application/octet-stream"),
  ).rejects.toThrow("SPOOL_ROOT_SYMLINK");
  expect(await readdir(realRoot)).toEqual([]);

  const fileRoot = join(parent, "not-a-dir");
  await writeFile(fileRoot, "x");
  const asFile = new PortabilitySpoolStorage({ root: fileRoot });
  await expect(
    asFile.put(key(), new Uint8Array([1]), "application/octet-stream"),
  ).rejects.toThrow("SPOOL_ROOT_INVALID");

  const root = join(parent, "spool");
  const spool = new PortabilitySpoolStorage({ root });
  const outside = join(parent, "outside");
  await mkdir(outside, { mode: 0o700 });
  await mkdir(root, { mode: 0o700 });
  await symlink(outside, join(root, "portability-spool"));
  const componentKey = key();
  await expect(
    spool.put(componentKey, new Uint8Array([9]), "application/octet-stream"),
  ).rejects.toThrow("SPOOL_PATH_REJECTED");
  expect(await readdir(outside)).toEqual([]);

  await rm(join(root, "portability-spool"));
  const objectKey = key();
  await spool.put(objectKey, new Uint8Array([5]), "application/octet-stream");
  const stored = await spool.pathForRead(objectKey);
  const target = join(parent, "target-bytes");
  await writeFile(target, new Uint8Array([8, 8]));
  await rm(stored);
  await symlink(target, stored);
  await expect(spool.pathForRead(objectKey)).rejects.toThrow(
    "SPOOL_PATH_REJECTED",
  );
  await expect(spool.open(objectKey)).rejects.toThrow("SPOOL_PATH_REJECTED");
  await expect(
    spool.put(objectKey, new Uint8Array([1]), "application/octet-stream"),
  ).rejects.toThrow("SPOOL_PATH_REJECTED");
  await expect(spool.delete(objectKey)).rejects.toThrow("SPOOL_PATH_REJECTED");
  expect(bytes(await readFile(target))).toEqual(new Uint8Array([8, 8]));
  expect((await lstat(stored)).isSymbolicLink()).toBe(true);
});

test("malformed reserved keys never reach primary; other keys forward the same signal", async () => {
  const parent = await workspace();
  const root = join(parent, "spool");
  const primary = fakePrimary();
  const spool = new PortabilitySpoolStorage({ root });
  const composite = new CompositeStoragePort({ primary, spool });
  expect(composite.primary).toBe(primary);
  expect(composite.spool).toBe(spool);
  const classified = composite.primary as StoragePort & { writerKind?: string };
  expect(classified.writerKind).toBe("local");
  expect("writerKind" in composite).toBe(false);

  const good = id();
  const malformed = [
    "portability-spool",
    "portability-spool/",
    `portability-spool/${good}`,
    `portability-spool/../${good}`,
    `portability-spool/${good}/${good}/extra`,
    `portability-spool/${good.toUpperCase()}/${good}`,
  ];
  for (const sample of malformed) {
    await expect(
      composite.put(sample, new Uint8Array([1]), "text/plain"),
    ).rejects.toThrow("SPOOL_KEY_REJECTED");
    await expect(composite.delete(sample)).rejects.toThrow(
      "SPOOL_KEY_REJECTED",
    );
  }
  await expect(
    composite.put(`../secret/${good}`, new Uint8Array([1]), "text/plain"),
  ).rejects.toThrow("Invalid storage key");
  const unknownPrefix = `unknown-prefix/${good}/${good}`;
  await composite.put(unknownPrefix, new Uint8Array([1]), "text/plain");
  expect(primary.calls.map((call) => call.key)).toEqual([unknownPrefix]);
  primary.calls.length = 0;

  const controller = new AbortController();
  const ordinary = `attachments/${good}/${good}`;
  await composite.put(ordinary, new Uint8Array([1]), "text/plain", {
    signal: controller.signal,
  });
  await composite.delete(ordinary, { signal: controller.signal });
  expect(
    await readAll(
      await composite.open(ordinary, { signal: controller.signal }),
    ),
  ).toEqual(new Uint8Array([7]));
  expect(primary.calls.map((call) => call.method)).toEqual([
    "put",
    "delete",
    "open",
  ]);
  for (const call of primary.calls) expect(call.signal).toBe(controller.signal);

  const reserved = key();
  await composite.put(
    reserved,
    new Uint8Array([3, 3]),
    "application/octet-stream",
  );
  expect(primary.calls).toHaveLength(3);
  expect(await readAll(await composite.open(reserved))).toEqual(
    new Uint8Array([3, 3]),
  );
  expect(primary.calls).toHaveLength(3);
});

test("abort is forwarded and a post-success abort rejects", async () => {
  const parent = await workspace();
  const root = join(parent, "spool");
  const controller = new AbortController();
  const primary = fakePrimary({
    onPut(options) {
      expect(options?.signal).toBe(controller.signal);
      controller.abort();
    },
  });
  const composite = new CompositeStoragePort({
    primary,
    spool: new PortabilitySpoolStorage({ root }),
  });
  await expect(
    composite.put("attachments/a/b", new Uint8Array([1]), "text/plain", {
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(primary.calls).toHaveLength(1);
  expect(primary.calls[0]?.signal).toBe(controller.signal);

  const spool = new PortabilitySpoolStorage({ root });
  const early = new AbortController();
  early.abort();
  await expect(
    spool.put(key(), new Uint8Array([1]), "application/octet-stream", {
      signal: early.signal,
    }),
  ).rejects.toMatchObject({ name: "AbortError" });

  const objectKey = key();
  let pulls = 0;
  const mid = new AbortController();
  const stream = new ReadableStream<Uint8Array>({
    pull(streamController) {
      pulls += 1;
      mid.abort();
      streamController.enqueue(new Uint8Array([1, 2, 3, 4]));
      streamController.close();
    },
  });
  await expect(
    spool.putStream(objectKey, stream, "application/octet-stream", {
      signal: mid.signal,
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(pulls).toBe(1);
  await expect(spool.open(objectKey)).rejects.toThrow("SPOOL_NOT_FOUND");
});

test("pathForRead honors an already aborted signal", async () => {
  const root = join(await workspace(), "spool");
  const spool = new PortabilitySpoolStorage({ root });
  const objectKey = key();
  await spool.put(objectKey, new Uint8Array([1]), "application/octet-stream");
  const controller = new AbortController();
  controller.abort();
  await expect(
    spool.pathForRead(objectKey, { signal: controller.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
});

test("open cancels the stream when post-open revalidation fails", async () => {
  const parent = await workspace();
  const root = join(parent, "spool");
  await mkdir(root, { mode: 0o700 });
  const spool = new PortabilitySpoolStorage({ root });
  const objectKey = key();
  const payload = new Uint8Array([4, 5]);
  await spool.put(objectKey, payload, "application/octet-stream");
  const filePath = await spool.pathForRead(objectKey);
  const openRoot = Object.getPrototypeOf(spool).assertRootStillDirectory as
    | (() => Promise<void>)
    | undefined;
  let checks = 0;
  (
    spool as unknown as { assertRootStillDirectory(): Promise<void> }
  ).assertRootStillDirectory = async () => {
    checks += 1;
    throw new Error("SPOOL_ROOT_INVALID");
  };
  expect(typeof openRoot).toBe("function");
  const before = await descriptorsOf(filePath);
  await expect(spool.open(objectKey)).rejects.toThrow("SPOOL_ROOT_INVALID");
  expect(checks).toBe(1);
  expect(await descriptorsOf(filePath)).toEqual(before);
  expect((await lstat(root)).mode & 0o777).toBe(0o700);
  expect(bytes(await readFile(filePath))).toEqual(payload);
  const again = new PortabilitySpoolStorage({ root });
  expect(await readAll(await again.open(objectKey))).toEqual(payload);
});

test("open rejection does not include a raw filesystem path", async () => {
  const root = join(await workspace(), "spool");
  const spool = new PortabilitySpoolStorage({ root });
  const missing = key();
  await expect(spool.open(missing)).rejects.toThrow("SPOOL_NOT_FOUND");
  try {
    await spool.open(missing);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    expect(message).toBe("SPOOL_NOT_FOUND");
    expect(message.includes(root)).toBe(false);
    expect(message.includes("portability-spool")).toBe(false);
  }
});
