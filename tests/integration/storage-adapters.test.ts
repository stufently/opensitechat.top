import { test, expect } from "vitest";
import { mkdtemp, readFile, stat, symlink, rm } from "node:fs/promises";
import { join } from "node:path";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";

test("private local objects round-trip atomically, streams and deletes; generated keys cannot traverse or follow symlinks", async () => {
  const root = await mkdtemp("/var/tmp/osc-storage-test.");
  const outside = await mkdtemp("/var/tmp/osc-storage-outside.");
  try {
    const storage = new LocalStorage(root);
    await storage.put("images/first", new Uint8Array([1, 2, 3]), "image/png");
    expect([
      ...new Uint8Array(
        await new Response(await storage.open("images/first")).arrayBuffer(),
      ),
    ]).toEqual([1, 2, 3]);
    expect((await stat(join(root, "images/first"))).mode & 0o777).toBe(0o600);
    await expect(
      storage.put("../escape", new Uint8Array([1]), "image/png"),
    ).rejects.toThrow();
    await symlink(outside, join(root, "escape"));
    await expect(
      storage.put("escape/stolen", new Uint8Array([1]), "image/png"),
    ).rejects.toThrow();
    await expect(readFile(join(outside, "stolen"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await storage.putStream(
      "archives/stream",
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array([4, 5]));
          c.close();
        },
      }),
      "application/zip",
    );
    expect([
      ...new Uint8Array(
        await new Response(await storage.open("archives/stream")).arrayBuffer(),
      ),
    ]).toEqual([4, 5]);
    await storage.delete("images/first");
    await storage.delete("images/first");
    await expect(storage.open("images/first")).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
test("failed streaming write never publishes a partial object or replaces an existing object", async () => {
  const root = await mkdtemp("/var/tmp/osc-storage-failure.");
  try {
    const storage = new LocalStorage(root);
    await storage.put("objects/current", new Uint8Array([8]), "image/png");
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array([9]));
        c.error(new Error("broken input"));
      },
    });
    await expect(
      storage.putStream("objects/current", stream, "image/png"),
    ).rejects.toThrow("broken input");
    expect([
      ...new Uint8Array(
        await new Response(await storage.open("objects/current")).arrayBuffer(),
      ),
    ]).toEqual([8]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("private S3 objects use only authenticated SDK requests and return streams, never client URLs", async () => {
  const { S3Storage } = await import(
    "../../packages/adapters/src/storage/s3.js"
  );
  const objects = new Map<string, Uint8Array>();
  const client = {
    async send(command: any) {
      const input = command.input;
      if (command.constructor.name === "ListMultipartUploadsCommand")
        return { Uploads: [], IsTruncated: false };
      if (command.constructor.name === "PutObjectCommand") {
        expect(input.CacheControl).toBe("private, no-store");
        objects.set(input.Key, input.Body);
        return {};
      }
      if (command.constructor.name === "GetObjectCommand")
        return {
          Body: {
            transformToWebStream() {
              return new ReadableStream({
                start(c) {
                  c.enqueue(objects.get(input.Key)!);
                  c.close();
                },
              });
            },
          },
        };
      if (command.constructor.name === "DeleteObjectCommand") {
        objects.delete(input.Key);
        return {};
      }
      throw new Error("Unexpected command");
    },
  };
  const storage = new S3Storage({
    bucket: "private-test",
    region: "test-region",
    client,
  });
  await storage.put("private/object", new Uint8Array([1, 2]), "image/png");
  expect([
    ...new Uint8Array(
      await new Response(await storage.open("private/object")).arrayBuffer(),
    ),
  ]).toEqual([1, 2]);
  await storage.delete("private/object");
  expect(objects.size).toBe(0);
  await expect(
    storage.put("../escape", new Uint8Array([1]), "image/png"),
  ).rejects.toThrow();
});
test("failed streamed S3 multipart upload aborts its private staging upload and never completes a partial object", async () => {
  const { S3Storage } = await import(
    "../../packages/adapters/src/storage/s3.js"
  );
  let parts = 0,
    aborted = 0,
    completed = 0;
  const client = {
    async send(command: any) {
      switch (command.constructor.name) {
        case "CreateMultipartUploadCommand":
          return { UploadId: "private-upload" };
        case "UploadPartCommand":
          parts++;
          if (parts === 2) throw new Error("storage unavailable");
          return { ETag: "first" };
        case "AbortMultipartUploadCommand":
          aborted++;
          return {};
        case "CompleteMultipartUploadCommand":
          completed++;
          return {};
        default:
          throw new Error("Unexpected command");
      }
    },
  };
  const storage = new S3Storage({
    bucket: "private-test",
    region: "test-region",
    client,
  });
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array(6 * 1024 * 1024));
      c.close();
    },
  });
  await expect(
    storage.putStream("archives/object", stream, "application/zip"),
  ).rejects.toThrow("storage unavailable");
  expect(parts).toBe(2);
  expect(aborted).toBe(1);
  expect(completed).toBe(0);
});
test("aborted S3 stream cancels its reader and aborts multipart with a fresh cleanup signal", async () => {
  const { S3Storage } = await import(
    "../../packages/adapters/src/storage/s3.js"
  );
  const controller = new AbortController();
  let cancelled = false,
    aborted = 0;
  const client = {
    async send(command: any, options: any) {
      if (command.constructor.name === "CreateMultipartUploadCommand")
        return { UploadId: "cancel-upload" };
      if (command.constructor.name === "AbortMultipartUploadCommand") {
        expect(options.abortSignal.aborted).toBe(false);
        aborted++;
        return {};
      }
      throw new Error("Unexpected command");
    },
  };
  const input = new ReadableStream<Uint8Array>({
    pull() {
      return new Promise(() => {});
    },
    cancel() {
      cancelled = true;
    },
  });
  const upload = new S3Storage({
    bucket: "private-test",
    region: "test-region",
    client,
  }).putStream("archive/cancel", input, "application/zip", {
    signal: controller.signal,
  });
  const failed = expect(upload).rejects.toThrow("cancelled");
  controller.abort(new Error("cancelled"));
  await failed;
  expect(cancelled).toBe(true);
  expect(aborted).toBe(1);
});
test("SIGKILL after a real staged local write is reclaimed by exact-key delete without deleting other keys", async () => {
  const { fork } = await import("node:child_process");
  const { readdir, writeFile } = await import("node:fs/promises");
  const { randomUUID } = await import("node:crypto");
  const root = await mkdtemp("/var/tmp/osc-storage-crash.");
  const child = fork("tests/fixtures/local-storage-crash-child.ts", [], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  try {
    const storage = new LocalStorage(root);
    await storage.put("objects/other", new Uint8Array([7]), "image/png");
    const sibling = `other.${randomUUID()}.pending`;
    await writeFile(join(root, "objects", sibling), new Uint8Array([8]), {
      mode: 0o600,
    });
    const written = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Private child staged-write deadline")),
        10000,
      );
      child.once("message", (message: any) => {
        clearTimeout(timer);
        message.written ? resolve() : reject(new Error("No real staged write"));
      });
      child.once("exit", () => {
        clearTimeout(timer);
        reject(new Error("Child exited before staged write"));
      });
    });
    child.send({ root, key: "objects/crash" });
    await written;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    expect(
      (await readdir(join(root, "objects"))).some(
        (name) => name.startsWith("crash.") && name.endsWith(".pending"),
      ),
    ).toBe(true);
    await storage.delete("objects/crash");
    expect(
      (await readdir(join(root, "objects"))).some(
        (name) => name.startsWith("crash.") && name.endsWith(".pending"),
      ),
    ).toBe(false);
    expect(await readFile(join(root, "objects", sibling))).toEqual(
      Buffer.from([8]),
    );
    expect(await readFile(join(root, "objects/other"))).toEqual(
      Buffer.from([7]),
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});
test("S3 exact-key delete aborts multipart remnants from a crashed writer while preserving similarly prefixed other keys", async () => {
  const { S3Storage } = await import(
    "../../packages/adapters/src/storage/s3.js"
  );
  const uploads = new Map([
    ["orphan", "archives/job"],
    ["other", "archives/job-other"],
  ]);
  const client = {
    async send(command: any) {
      if (command.constructor.name === "DeleteObjectCommand") return {};
      if (command.constructor.name === "ListMultipartUploadsCommand")
        return {
          Uploads: [...uploads].map(([UploadId, Key]) => ({ UploadId, Key })),
          IsTruncated: false,
        };
      if (command.constructor.name === "AbortMultipartUploadCommand") {
        uploads.delete(command.input.UploadId);
        return {};
      }
      throw new Error("Unexpected SDK request");
    },
  };
  await new S3Storage({
    bucket: "private-test",
    region: "test-region",
    client,
  }).delete("archives/job");
  expect(uploads.has("orphan")).toBe(false);
  expect(uploads.has("other")).toBe(true);
});
