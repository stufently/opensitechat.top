import type { ArchiveReader } from "../../../domain/src/ports/archives.js";
/**
 * ZIP64 archive adapter. yazl writes STORE entries. yauzl supplies central
 * directory metadata. Payload bytes, CRC, and SHA-256 are measured here.
 * Callers own database transactions; this module only touches the streams and
 * the private spool fd it was given.
 */
import { createHash } from "node:crypto";
import {
  close as closeFd,
  constants,
  fstat,
  open as openFd,
  read as readFd,
  readSync,
  type Stats,
} from "node:fs";
import {
  Readable,
  Transform,
  type Readable as NodeReadable,
} from "node:stream";

import {
  ArchiveErrorCodes,
  ArchiveFormatError,
  PRODUCTION_LIMITS,
  type ArchiveErrorCode,
  type EntityName,
  type ManifestV1,
  type PlannedEntry,
} from "../../../domain/src/portability/protocol/archive-types.js";
import {
  assertEntityBoundary,
  assertManifestEntries,
  validateManifest,
} from "../../../domain/src/portability/protocol/manifest.js";
import {
  EntryBudget,
  StreamMeter,
  assertEntryBoundary,
} from "../../../domain/src/portability/protocol/streams.js";
import {
  verifyArchiveEnvelope,
  type EnvelopeClaim,
  type RandomAccess,
} from "./zip-envelope.js";

import yazlModule from "yazl";
import yauzlModule from "yauzl";

const CODE_SET = new Set<string>(Object.values(ArchiveErrorCodes));
const MAX_SPAN =
  PRODUCTION_LIMITS.maxExpandedBytes + PRODUCTION_LIMITS.maxManifestBytes;
const STOP_MS = 5000;

function openNumeric(path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    openFd(path, constants.O_RDONLY | constants.O_NOFOLLOW, (error, fd) => {
      if (error) reject(error);
      else resolve(fd);
    });
  });
}

function statNumeric(fd: number): Promise<Stats> {
  return new Promise((resolve, reject) => {
    fstat(fd, (error, stats) => {
      if (error) reject(error);
      else resolve(stats);
    });
  });
}

function readNumeric(
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
): Promise<number> {
  return new Promise((resolve, reject) => {
    readFd(fd, buffer, offset, length, position, (error, bytesRead) => {
      if (error) reject(error);
      else resolve(bytesRead);
    });
  });
}

function closeNumeric(fd: number): Promise<void> {
  return new Promise((resolve, reject) => {
    closeFd(fd, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function deadline(promise: Promise<void>, ms = STOP_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new ArchiveFormatError("entry_bounds")),
      ms,
    );
    promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(
          error instanceof ArchiveFormatError
            ? error
            : new ArchiveFormatError("entry_bounds"),
        );
      },
    );
  });
}

export interface WriteArchiveInput {
  readonly manifest: ManifestV1;
  readonly openEntity: (
    name: EntityName,
    signal: AbortSignal,
  ) => ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;
  readonly openFile: (
    sha256: string,
    signal: AbortSignal,
  ) => ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;
  readonly signal?: AbortSignal;
}

export interface ArchiveCompletion {
  readonly sha256: string;
  readonly bytes: bigint;
}

export interface WriteArchiveHandle {
  readonly stream: ReadableStream<Uint8Array>;
  readonly completion: Promise<ArchiveCompletion>;
  cancel(): Promise<void>;
}

export interface OpenArchiveInput {
  readonly path: string;
  readonly expectedArchiveHash: string;
  readonly signal?: AbortSignal;
}

export type { ArchiveReader } from "../../../domain/src/ports/archives.js";

interface YazlOptions {
  compress?: boolean;
  forceZip64Format?: boolean;
  mode?: number;
  size?: number;
}

interface YazlZipFile {
  addBuffer(buffer: Buffer, metadataPath: string, options?: YazlOptions): void;
  addReadStreamLazy(
    metadataPath: string,
    options: YazlOptions,
    getReadStream: (
      done: (err: Error | null, stream?: NodeReadable) => void,
    ) => void,
  ): void;
  end(
    options?: { forceZip64Format?: boolean },
    callback?: (finalSize: number) => void,
  ): void;
  outputStream: NodeReadable;
  on(event: "error", listener: (error: unknown) => void): void;
}

interface YazlApi {
  ZipFile: new () => YazlZipFile;
}

interface YauzlEntry {
  fileName: Buffer | string;
  compressedSize: number;
  uncompressedSize: number;
  compressionMethod: number;
  generalPurposeBitFlag?: number;
  flags?: number;
  crc32: number;
  relativeOffsetOfLocalHeader: number;
  externalFileAttributes: number;
  extraFields?: ReadonlyArray<{ id: number; data: Buffer }>;
}

interface YauzlLocalHeader {
  fileDataStart?: number;
  fileName?: Buffer | string;
  generalPurposeBitFlag?: number;
  flags?: number;
  compressionMethod?: number;
  crc32?: number;
}

interface YauzlZipFile {
  eachEntry(): AsyncIterable<YauzlEntry>;
  openReadStreamPromise(
    entry: YauzlEntry,
    options?: { decodeFileData?: boolean },
  ): Promise<NodeReadable>;
  readLocalFileHeaderPromise(
    entry: YauzlEntry,
    options?: { minimal?: boolean },
  ): Promise<YauzlLocalHeader>;
  close(): void;
  once(event: "close", listener: () => void): void;
  once(event: "error", listener: (error: unknown) => void): void;
  on(event: "error", listener: (error: unknown) => void): void;
}

interface YauzlApi {
  fromFdPromise(
    fd: number,
    options: {
      lazyEntries: boolean;
      autoClose: boolean;
      decodeStrings: boolean;
      validateEntrySizes: boolean;
      strictFileNames: boolean;
    },
  ): Promise<YauzlZipFile>;
}

function yazlApi(): YazlApi {
  const mod = yazlModule as unknown as YazlApi & { default?: YazlApi };
  const resolved = typeof mod.ZipFile === "function" ? mod : mod.default;
  if (!resolved || typeof resolved.ZipFile !== "function") fail("entry_bounds");
  return resolved;
}

function yauzlApi(): YauzlApi {
  const mod = yauzlModule as unknown as YauzlApi & { default?: YauzlApi };
  const resolved = typeof mod.fromFdPromise === "function" ? mod : mod.default;
  if (!resolved || typeof resolved.fromFdPromise !== "function")
    fail("entry_bounds");
  return resolved;
}

function fail(code: ArchiveErrorCode): never {
  throw new ArchiveFormatError(code);
}

function sanitize(err: unknown): ArchiveFormatError {
  if (err instanceof ArchiveFormatError) return err;
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && CODE_SET.has(code))
      return new ArchiveFormatError(code as ArchiveErrorCode);
  }
  if (err instanceof Error && err.name === "AbortError")
    return new ArchiveFormatError("stream_cancelled");
  return new ArchiveFormatError("entry_bounds");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) fail("stream_cancelled");
}

function safeSize(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER))
    fail("entry_unsafe_integer");
  return Number(value);
}

function fdAccess(fd: number, size: bigint): RandomAccess {
  return {
    size,
    readAt(offset, length) {
      if (offset < 0n || length < 0 || offset + BigInt(length) > size)
        fail("entry_bounds");
      if (offset > BigInt(Number.MAX_SAFE_INTEGER))
        fail("entry_unsafe_integer");
      const buf = Buffer.alloc(length);
      const n = readSync(fd, buf, 0, length, Number(offset));
      if (n !== length) fail("entry_bounds");
      return buf;
    },
  };
}

function serializeManifest(manifest: ManifestV1): Buffer {
  const body = {
    format: manifest.format,
    schema_version: manifest.schema_version,
    archive_id: manifest.archive_id,
    created_at: manifest.created_at,
    source_app_version: manifest.source_app_version,
    source: manifest.source,
    scope: { site_ids: [...manifest.scope.site_ids] },
    source_ids: manifest.source_ids,
    entities: manifest.entities.map((entity) => ({
      name: entity.name,
      path: entity.path,
      count: entity.count,
      bytes: entity.bytes,
      sha256: entity.sha256,
    })),
    files: manifest.files.map((file) => ({
      sha256: file.sha256,
      bytes: file.bytes,
      media_type: file.media_type,
    })),
    dropped_metadata: [...manifest.dropped_metadata],
  };
  const encoded = Buffer.from(JSON.stringify(body), "utf8");
  if (BigInt(encoded.byteLength) > PRODUCTION_LIMITS.maxManifestBytes)
    fail("entry_manifest_size");
  return encoded;
}

interface ExpectedBody {
  readonly bytes: bigint;
  readonly sha256: string;
  readonly count?: number;
}

function isWebStream(value: unknown): value is ReadableStream<Uint8Array> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ReadableStream<Uint8Array>).getReader === "function"
  );
}

function meteringStream(
  expected: ExpectedBody,
  signal: AbortSignal,
  mark: (err: ArchiveFormatError) => void,
): Transform {
  const meter = new StreamMeter();
  let seen = 0n;
  let lines = 0;
  let lineLength = 0;
  let endedWithLf = expected.count === undefined || expected.bytes === 0n;
  const countLines = expected.count !== undefined;
  return new Transform({
    transform(chunk, _enc, callback) {
      try {
        throwIfAborted(signal);
        if (!(chunk instanceof Uint8Array)) fail("stream_type");
        const copy = new Uint8Array(chunk.byteLength);
        copy.set(chunk);
        const next = seen + BigInt(copy.byteLength);
        if (next > expected.bytes) fail("entry_size_mismatch");
        meter.update(copy);
        seen = next;
        if (countLines) {
          for (const byte of copy) {
            if (byte === 0x0d) fail("stream_newline");
            if (byte === 0x0a) {
              if (lineLength === 0) fail("stream_blank");
              lines += 1;
              lineLength = 0;
              endedWithLf = true;
            } else {
              lineLength += 1;
              endedWithLf = false;
              if (lineLength > PRODUCTION_LIMITS.maxNdjsonLineBytes)
                fail("stream_line");
            }
          }
        }
        callback(null, copy);
      } catch (error) {
        const safe = sanitize(error);
        mark(safe);
        callback(safe);
      }
    },
    flush(callback) {
      try {
        throwIfAborted(signal);
        const finished = meter.finish();
        if (finished.bytes !== seen || finished.bytes !== expected.bytes)
          fail("entry_size_mismatch");
        if (finished.sha256 !== expected.sha256) fail("entry_hash_mismatch");
        if (countLines) {
          if (lineLength !== 0 || !endedWithLf) fail("stream_newline");
          if (lines !== expected.count) fail("entry_count");
        }
        callback();
      } catch (error) {
        const safe = sanitize(error);
        mark(safe);
        callback(safe);
      }
    },
  });
}

interface LiveSource {
  destroy(): void;
  done: Promise<void>;
}

function adoptSource(
  source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  signal: AbortSignal,
  live: Set<LiveSource>,
): NodeReadable {
  throwIfAborted(signal);
  let finished = false;
  let resolveDone: () => void = () => {};
  let rejectDone: (error: ArchiveFormatError) => void = () => {};
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const finish = (error?: ArchiveFormatError): void => {
    if (finished) return;
    finished = true;
    live.delete(record);
    if (error && !isBenign(error)) rejectDone(error);
    else resolveDone();
  };
  const record: LiveSource = {
    destroy(): void {
      if (finished) return;
      stopping();
    },
    done,
  };
  let stopping = (): void => {
    finish(new ArchiveFormatError("stream_cancelled"));
  };
  live.add(record);
  void done.catch(() => undefined);

  if (isWebStream(source)) {
    const reader = source.getReader();
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      try {
        reader.releaseLock();
      } catch {
        // cancel() already released the lock. A later cancel would throw TypeError.
      }
    };
    stopping = (): void => {
      if (finished) return;
      void reader.cancel(new ArchiveFormatError("stream_cancelled")).then(
        () => {
          release();
          finish();
        },
        (error: unknown) => {
          release();
          finish(isBenign(error) ? undefined : sanitize(error));
        },
      );
    };
    return Readable.from(
      (async function* () {
        try {
          while (!finished) {
            throwIfAborted(signal);
            const next = await reader.read();
            if (finished) return;
            if (next.done) return;
            if (!(next.value instanceof Uint8Array)) fail("stream_type");
            yield next.value;
          }
        } catch (error) {
          finish(sanitize(error));
          throw sanitize(error);
        } finally {
          release();
          finish();
        }
      })(),
    );
  }

  const iterator = source[Symbol.asyncIterator]();
  stopping = (): void => {
    if (finished) return;
    void Promise.resolve(iterator.return?.(undefined)).then(
      () => finish(),
      (error: unknown) => finish(isBenign(error) ? undefined : sanitize(error)),
    );
  };
  return Readable.from(
    (async function* () {
      try {
        while (!finished) {
          throwIfAborted(signal);
          const next = await iterator.next();
          if (finished) return;
          if (next.done) return;
          if (!(next.value instanceof Uint8Array)) fail("stream_type");
          yield next.value;
        }
      } catch (error) {
        finish(sanitize(error));
        throw sanitize(error);
      } finally {
        finish();
      }
    })(),
  );
}

export function writeArchive(input: WriteArchiveInput): WriteArchiveHandle {
  const manifest = validateManifest(input.manifest);
  throwIfAborted(input.signal);
  const parent = input.signal;
  const controller = new AbortController();
  let cancelArchive: () => Promise<void> = async () => {};
  const onParent = (): void => {
    void cancelArchive().catch(() => undefined);
  };
  const detachParent = (): void => {
    parent?.removeEventListener("abort", onParent);
  };
  if (parent) {
    if (parent.aborted) controller.abort();
    else parent.addEventListener("abort", onParent, { once: true });
  }
  const manifestBytes = serializeManifest(manifest);
  let planned = BigInt(manifestBytes.byteLength);
  const entryTotal = 1 + manifest.entities.length + manifest.files.length;
  if (entryTotal > PRODUCTION_LIMITS.maxEntries) fail("entry_count");
  for (const entity of manifest.entities) planned += BigInt(entity.bytes);
  for (const file of manifest.files) planned += BigInt(file.bytes);
  if (planned > PRODUCTION_LIMITS.maxExpandedBytes) fail("entry_budget");

  const zip = new (yazlApi().ZipFile)();
  const live = new Set<LiveSource>();
  let entryFailure: ArchiveFormatError | null = null;
  const mark = (err: ArchiveFormatError): void => {
    entryFailure ??= err;
  };
  let archiveFailed = false;
  const failClosed = (error: unknown): void => {
    const safe = sanitize(error);
    mark(safe);
    if (archiveFailed) return;
    archiveFailed = true;
    void cancelArchive().catch(() => undefined);
  };
  zip.on("error", failClosed);
  const signal = controller.signal;

  const lazy = (
    name: string,
    expected: ExpectedBody,
    open: () => ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  ): void => {
    zip.addReadStreamLazy(
      name,
      {
        compress: false,
        forceZip64Format: true,
        mode: 0o100600,
        size: safeSize(expected.bytes),
      },
      (done) => {
        try {
          throwIfAborted(signal);
          const opened = open();
          const node = adoptSource(opened, signal, live);
          const metered = meteringStream(expected, signal, mark);
          const pipe: LiveSource = {
            destroy(): void {
              metered.destroy();
              node.destroy();
            },
            done: new Promise<void>((resolve) => {
              let pending = 2;
              const one = (): void => {
                pending -= 1;
                if (pending === 0) resolve();
              };
              metered.once("close", one);
              node.once("close", one);
            }),
          };
          live.add(pipe);
          metered.once("close", () => live.delete(pipe));
          node.on("error", (error) => {
            metered.destroy();
            failClosed(error);
          });
          metered.on("error", (error) => {
            node.destroy();
            failClosed(error);
          });
          node.pipe(metered);
          done(null, metered);
        } catch (error) {
          const safe = sanitize(error);
          mark(safe);
          done(safe);
        }
      },
    );
  };

  zip.addBuffer(manifestBytes, "manifest.json", {
    compress: false,
    forceZip64Format: true,
    mode: 0o100600,
  });
  for (const entity of manifest.entities) {
    lazy(
      entity.path,
      {
        bytes: BigInt(entity.bytes),
        sha256: entity.sha256,
        count: entity.count,
      },
      () => input.openEntity(entity.name, signal),
    );
  }
  for (const file of manifest.files) {
    lazy(
      `files/${file.sha256}`,
      { bytes: BigInt(file.bytes), sha256: file.sha256 },
      () => input.openFile(file.sha256, signal),
    );
  }

  const hash = createHash("sha256");
  let bytesOut = 0n;
  const counter = new Transform({
    transform(chunk, _enc, callback) {
      try {
        const buf = chunk instanceof Uint8Array ? chunk : fail("stream_type");
        hash.update(buf);
        bytesOut += BigInt(buf.byteLength);
        if (bytesOut > MAX_SPAN) fail("entry_budget");
        callback(null, buf);
      } catch (error) {
        callback(sanitize(error));
      }
    },
  });
  zip.outputStream.on("error", (error) => {
    counter.destroy();
    failClosed(error);
  });
  zip.outputStream.pipe(counter);
  zip.end({ forceZip64Format: true });

  let settled = false;
  let resolveCompletion: (value: ArchiveCompletion) => void = () => {};
  let rejectCompletion: (reason: ArchiveFormatError) => void = () => {};
  const completion = new Promise<ArchiveCompletion>((resolve, reject) => {
    resolveCompletion = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    rejectCompletion = (reason: ArchiveFormatError) => {
      if (settled) return;
      settled = true;
      detachParent();
      reject(reason);
    };
  });
  void completion.catch(() => undefined);

  const outputClosed = new Promise<void>((resolve) => {
    counter.once("close", () => resolve());
  });

  const finishOk = (): void => {
    try {
      throwIfAborted(signal);
      if (entryFailure) throw entryFailure;
      detachParent();
      resolveCompletion(
        Object.freeze({ sha256: hash.digest("hex"), bytes: bytesOut }),
      );
    } catch (error) {
      rejectCompletion(sanitize(error));
    }
  };
  counter.on("end", finishOk);
  counter.on("error", (error) =>
    rejectCompletion(entryFailure ?? sanitize(error)),
  );

  let cancelPromise: Promise<void> | undefined;
  const cancel = (): Promise<void> => {
    if (cancelPromise) return cancelPromise;
    cancelPromise = (async () => {
      controller.abort();
      const pending = [...live];
      for (const item of pending) item.destroy();
      if (!counter.destroyed) counter.destroy();
      if (
        typeof zip.outputStream.destroy === "function" &&
        !zip.outputStream.destroyed
      )
        zip.outputStream.destroy();
      const stops = await Promise.all(
        pending.map(async (item) => {
          try {
            await deadline(item.done);
            return true;
          } catch {
            return false;
          }
        }),
      );
      let outputStopped = true;
      try {
        await deadline(outputClosed);
      } catch {
        outputStopped = false;
      }
      rejectCompletion(
        entryFailure ?? new ArchiveFormatError("stream_cancelled"),
      );
      detachParent();
      if (stops.some((stopped) => !stopped) || !outputStopped)
        fail("entry_bounds");
    })();
    return cancelPromise;
  };
  cancelArchive = cancel;

  const inner = Readable.toWeb(counter) as ReadableStream<Uint8Array>;
  const innerReader = inner.getReader();
  const web = new ReadableStream<Uint8Array>({
    async pull(streamController) {
      const next = await innerReader.read();
      if (next.done) {
        streamController.close();
        return;
      }
      streamController.enqueue(next.value);
    },
    cancel() {
      return cancel();
    },
  });

  return Object.freeze({ stream: web, completion, cancel });
}

function isBenign(error: unknown): boolean {
  if (error instanceof ArchiveFormatError && error.code === "stream_cancelled")
    return true;
  return error instanceof Error && error.name === "AbortError";
}

function sizeOf(value: number): bigint {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    fail("entry_unsafe_integer");
  return BigInt(value);
}

function rawName(entry: YauzlEntry): Buffer {
  if (!Buffer.isBuffer(entry.fileName)) fail("entry_name");
  return entry.fileName;
}

function entryFlags(entry: YauzlEntry): number {
  const value = entry.generalPurposeBitFlag ?? entry.flags;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > 0xffff
  )
    fail("entry_bounds");
  return value;
}

async function hashFd(
  fd: number,
  size: bigint,
  signal: AbortSignal | undefined,
): Promise<string> {
  const hash = createHash("sha256");
  const buf = Buffer.alloc(1024 * 1024);
  let offset = 0n;
  while (offset < size) {
    throwIfAborted(signal);
    const step =
      size - offset > BigInt(buf.length) ? buf.length : Number(size - offset);
    const bytesRead = await readNumeric(fd, buf, 0, step, Number(offset));
    if (bytesRead !== step) fail("entry_bounds");
    hash.update(buf.subarray(0, bytesRead));
    offset += BigInt(bytesRead);
  }
  throwIfAborted(signal);
  return hash.digest("hex");
}

function claimFromEntry(entry: YauzlEntry): EnvelopeClaim {
  if (
    !Buffer.isBuffer(entry.fileName) ||
    entry.fileName.length === 0 ||
    entry.fileName.length > PRODUCTION_LIMITS.maxNameBytes
  ) {
    fail("entry_name");
  }
  if (entry.extraFields?.some((field) => field.id === 0x7075))
    fail("entry_name");
  const compressedBytes = sizeOf(entry.compressedSize);
  const expandedBytes = sizeOf(entry.uncompressedSize);
  const localHeaderOffset = sizeOf(entry.relativeOffsetOfLocalHeader);
  if (
    compressedBytes > MAX_SPAN ||
    expandedBytes > PRODUCTION_LIMITS.maxExpandedBytes ||
    localHeaderOffset > MAX_SPAN
  ) {
    fail("entry_bounds");
  }
  if (
    typeof entry.externalFileAttributes !== "number" ||
    !Number.isSafeInteger(entry.externalFileAttributes)
  ) {
    fail("entry_unsafe_integer");
  }
  return {
    name: entry.fileName,
    compressionMethod: entry.compressionMethod,
    flags: entryFlags(entry),
    crc32: entry.crc32 >>> 0,
    compressedBytes,
    expandedBytes,
    localHeaderOffset,
    externalFileAttributes: entry.externalFileAttributes >>> 0,
  };
}

function settleReadable(node: NodeReadable): Promise<void> {
  if (node.closed) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new ArchiveFormatError("entry_bounds")),
      STOP_MS,
    );
    const finish = (): void => {
      clearTimeout(timer);
      resolve();
    };
    node.once("close", finish);
    if (!node.destroyed) node.destroy();
    if (node.closed) finish();
  });
}

function closeOwnedZip(zipfile: YauzlZipFile): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new ArchiveFormatError("entry_bounds"));
    }, STOP_MS);
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const failClose = (error: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(sanitize(error));
    };
    zipfile.once("close", finish);
    zipfile.once("error", failClose);
    try {
      zipfile.close();
    } catch (error) {
      failClose(error);
    }
  });
}

function sameStat(
  before: { dev: number; ino: number; size: number },
  after: { dev: number; ino: number; size: number },
): void {
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size
  )
    fail("entry_bounds");
}

export async function openArchive(
  input: OpenArchiveInput,
): Promise<ArchiveReader> {
  throwIfAborted(input.signal);
  if (
    typeof input.expectedArchiveHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(input.expectedArchiveHash)
  ) {
    fail("manifest_hash");
  }
  if (typeof input.path !== "string" || input.path.length === 0)
    fail("entry_bounds");
  let fd: number;
  try {
    fd = await openNumeric(input.path);
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "ELOOP") fail("entry_symlink");
    if (code === "EISDIR") fail("entry_directory");
    fail("entry_bounds");
  }
  let zipfile: YauzlZipFile | undefined;
  let zipOwnsFd = false;
  let closePromise: Promise<void> | undefined;
  let readerClosed = false;
  let activeNode: NodeReadable | undefined;
  let activeTerminal: Promise<void> = Promise.resolve();
  const signal = input.signal;
  const onSignal = (): void => {
    if (activeNode && !activeNode.destroyed)
      activeNode.destroy(new ArchiveFormatError("stream_cancelled"));
  };
  if (signal) {
    if (signal.aborted) onSignal();
    else signal.addEventListener("abort", onSignal, { once: true });
  }
  const releaseActive = (): void => {
    activeNode = undefined;
  };
  const closeReader = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      readerClosed = true;
      const node = activeNode;
      if (node) {
        node.on("error", () => undefined);
        if (!node.destroyed)
          node.destroy(new ArchiveFormatError("stream_cancelled"));
      }
      try {
        await deadline(activeTerminal);
      } catch (error) {
        throw error instanceof ArchiveFormatError
          ? error
          : new ArchiveFormatError("entry_bounds");
      }
      if (signal) signal.removeEventListener("abort", onSignal);
      if (zipOwnsFd && zipfile) {
        zipOwnsFd = false;
        await closeOwnedZip(zipfile);
        return;
      }
      if (!zipOwnsFd) {
        const owned = fd;
        fd = -1;
        if (owned >= 0) await closeNumeric(owned);
      }
    })();
    return closePromise;
  };
  try {
    const first = await statNumeric(fd);
    if (!first.isFile())
      fail(
        first.isSymbolicLink()
          ? "entry_symlink"
          : first.isDirectory()
            ? "entry_directory"
            : "entry_special",
      );
    if (!Number.isSafeInteger(first.size) || first.size < 22)
      fail("entry_bounds");
    const size = BigInt(first.size);
    if (size > MAX_SPAN) fail("entry_budget");
    const digest = await hashFd(fd, size, input.signal);
    if (digest !== input.expectedArchiveHash) fail("manifest_hash");
    const second = await statNumeric(fd);
    sameStat(first, second);
    throwIfAborted(input.signal);
    try {
      zipfile = await yauzlApi().fromFdPromise(fd, {
        lazyEntries: true,
        autoClose: false,
        decodeStrings: false,
        validateEntrySizes: true,
        strictFileNames: false,
      });
      zipOwnsFd = true;
    } catch (error) {
      zipOwnsFd = false;
      throw error instanceof ArchiveFormatError ? error : sanitize(error);
    }
    const opened = zipfile;
    opened.on("error", () => undefined);
    const listed: YauzlEntry[] = [];
    const claims: EnvelopeClaim[] = [];
    let seen = 0;
    for await (const entry of opened.eachEntry()) {
      throwIfAborted(input.signal);
      seen += 1;
      if (seen > PRODUCTION_LIMITS.maxEntries) fail("entry_count");
      const claim = claimFromEntry(entry);
      listed.push(entry);
      claims.push(claim);
    }
    throwIfAborted(input.signal);
    const bound = await statNumeric(fd);
    sameStat(first, bound);
    const verified = verifyArchiveEnvelope(fdAccess(fd, size), claims);
    if (verified.length !== listed.length || claims.length !== listed.length)
      fail("entry_count");
    for (let i = 0; i < listed.length; i += 1) {
      const local = await opened.readLocalFileHeaderPromise(listed[i]!, {
        minimal: false,
      });
      if (
        typeof local.fileDataStart !== "number" ||
        !Number.isSafeInteger(local.fileDataStart)
      )
        fail("entry_unsafe_integer");
      if (BigInt(local.fileDataStart) !== verified[i]!.dataStart)
        fail("entry_bounds");
      if (
        Buffer.isBuffer(local.fileName) &&
        !local.fileName.equals(rawName(listed[i]!))
      )
        fail("entry_name");
      const localFlags = local.generalPurposeBitFlag ?? local.flags;
      if (localFlags !== undefined && localFlags !== claims[i]!.flags)
        fail("entry_bounds");
    }
    const plannedRaw = verified.map((entry) => ({
      name: entry.name,
      compressedBytes: entry.compressedBytes,
      expandedBytes: entry.expandedBytes,
      compressionMethod: entry.compressionMethod,
      flags: entry.flags,
      externalFileAttributes: entry.externalFileAttributes,
      localHeaderOffset: entry.localHeaderOffset,
      dataStart: entry.dataStart,
      dataEnd: entry.dataEnd,
      crc32: entry.crc32,
    }));
    const budget = EntryBudget.admit(plannedRaw);
    assertOrderAgrees(verified, budget.entries);
    const byName = new Map(
      budget.entries.map((entry, index) => [
        entry.name,
        { planned: entry, yauzl: listed[index]!, verified: verified[index]! },
      ]),
    );
    const manifestEntry = byName.get("manifest.json");
    if (!manifestEntry) fail("entry_manifest");
    let active = false;
    const consumed = new Set<string>();
    let aggregate = 0n;
    let validatedManifest: ManifestV1 | undefined;

    const streamEntry = async function* (
      name: string,
    ): AsyncGenerator<Uint8Array> {
      throwIfAborted(signal);
      if (readerClosed) fail("stream_cancelled");
      if (active) fail("stream_checksum_state");
      if (consumed.has(name)) fail("entry_duplicate");
      const found = byName.get(name);
      if (!found) fail("entry_name");
      active = true;
      consumed.add(name);
      let terminal: () => void = () => {};
      activeTerminal = new Promise<void>((resolve) => {
        terminal = resolve;
      });
      let node: NodeReadable | undefined;
      let complete = false;
      let pending: ArchiveFormatError | undefined;
      try {
        node = await opened.openReadStreamPromise(found.yauzl);
        node.on("error", () => undefined);
        activeNode = node;
        if (readerClosed || signal?.aborted) {
          node.destroy(new ArchiveFormatError("stream_cancelled"));
          fail("stream_cancelled");
        }
        const meter = new StreamMeter();
        let produced = 0n;
        let lines = 0;
        let lineLength = 0;
        if (
          aggregate + found.planned.expandedBytes >
          budget.limits.maxExpandedBytes
        )
          fail("entry_budget");
        for await (const chunk of node) {
          if (readerClosed || signal?.aborted) fail("stream_cancelled");
          if (!(chunk instanceof Uint8Array)) fail("stream_type");
          const view = new Uint8Array(chunk.byteLength);
          view.set(chunk);
          const next = produced + BigInt(view.byteLength);
          if (next > found.planned.expandedBytes) fail("entry_size_mismatch");
          if (
            aggregate + BigInt(view.byteLength) >
            budget.limits.maxExpandedBytes
          )
            fail("entry_budget");
          if (found.planned.kind === "entity") {
            for (const byte of view) {
              if (byte === 0x0d) fail("stream_newline");
              if (byte === 0x0a) {
                if (lineLength === 0) fail("stream_blank");
                lines += 1;
                lineLength = 0;
              } else {
                lineLength += 1;
                if (lineLength > PRODUCTION_LIMITS.maxNdjsonLineBytes)
                  fail("stream_line");
              }
            }
          }
          meter.update(view);
          produced = next;
          aggregate += BigInt(view.byteLength);
          if (readerClosed || signal?.aborted) fail("stream_cancelled");
          yield view;
        }
        if (readerClosed || signal?.aborted) fail("stream_cancelled");
        const measured = meter.finish();
        assertEntryBoundary(found.planned, {
          compressedBytes:
            found.planned.compressionMethod === 0
              ? measured.bytes
              : found.planned.compressedBytes,
          expandedBytes: measured.bytes,
          crc32: measured.crc32,
          sha256: measured.sha256,
        });
        if (found.planned.kind === "manifest") {
          if (measured.bytes > PRODUCTION_LIMITS.maxManifestBytes)
            fail("entry_manifest_size");
        }
        if (found.planned.kind === "entity") {
          if (lineLength !== 0) fail("stream_newline");
          if (!validatedManifest) fail("entry_manifest");
          const row = validatedManifest.entities.find(
            (entity) => entity.path === found.planned.name,
          );
          if (!row) fail("entry_name");
          assertEntityBoundary(row, {
            bytes: measured.bytes,
            sha256: measured.sha256,
            count: lines,
          });
        }
        if (
          found.planned.kind === "file" &&
          measured.sha256 !== found.planned.fileSha256
        )
          fail("entry_hash_mismatch");
        throwIfAborted(signal);
        complete = true;
      } catch (error) {
        pending = error instanceof ArchiveFormatError ? error : sanitize(error);
      } finally {
        const current = node;
        activeNode = undefined;
        if (current) {
          try {
            await deadline(settleReadable(current));
          } catch (error) {
            pending ??=
              error instanceof ArchiveFormatError
                ? error
                : new ArchiveFormatError("entry_bounds");
          }
        }
        active = false;
        releaseActive();
        terminal();
        if (!complete && !pending) {
          pending = new ArchiveFormatError(
            readerClosed || signal?.aborted
              ? "stream_cancelled"
              : "entry_size_mismatch",
          );
        }
        if (pending) {
          // biome-ignore lint/correctness/noUnsafeFinally: Iterator return must reject incomplete reads after cleanup, including an earlier captured error.
          throw pending;
        }
      }
    };

    const manifestBytes = await readAll(
      streamEntry("manifest.json"),
      manifestEntry.planned.expandedBytes,
    );
    let parsed: unknown;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(
        manifestBytes,
      );
      parsed = JSON.parse(text);
    } catch {
      fail("stream_json");
    }
    const validated = validateManifest(parsed);
    validatedManifest = validated;
    assertManifestEntries(validated, budget.entries);
    throwIfAborted(signal);
    return Object.freeze({
      manifest: validated,
      entries: budget.entries,
      open(name: string): AsyncIterable<Uint8Array> {
        if (readerClosed) {
          // biome-ignore lint/correctness/useYield: A closed reader returns a lazy async iterator that rejects its first read.
          return (async function* () {
            fail("stream_cancelled");
          })();
        }
        return streamEntry(name);
      },
      close: closeReader,
    });
  } catch (error) {
    try {
      await closeReader();
    } catch (closeError) {
      if (!(error instanceof ArchiveFormatError)) throw sanitize(closeError);
    }
    throw error instanceof ArchiveFormatError ? error : sanitize(error);
  }
}

function assertOrderAgrees(
  verified: readonly { name: string }[],
  planned: readonly PlannedEntry[],
): void {
  if (verified.length !== planned.length) fail("entry_count");
  for (let i = 0; i < verified.length; i += 1) {
    if (verified[i]!.name !== planned[i]!.name) fail("entry_name");
  }
}

async function readAll(
  source: AsyncIterable<Uint8Array>,
  cap: bigint,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0n;
  for await (const chunk of source) {
    total += BigInt(chunk.byteLength);
    if (total > cap || total > PRODUCTION_LIMITS.maxManifestBytes)
      fail("entry_manifest_size");
    parts.push(chunk);
  }
  const out = new Uint8Array(Number(total));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}
