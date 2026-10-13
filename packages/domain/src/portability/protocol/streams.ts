import { createHash } from "node:crypto";

import {
  ArchiveFormatError,
  ENTITY_NAMES,
  PRODUCTION_LIMITS,
  type CentralEntryMeta,
  type EntityName,
  type LimitOverrides,
  type MeasuredEntry,
  type PlannedEntry,
} from "./archive-types.js";

const ENTITY_SET = new Set<string>(ENTITY_NAMES);
const ENTRY_KEYS = [
  "name",
  "compressedBytes",
  "expandedBytes",
  "compressionMethod",
  "flags",
  "externalFileAttributes",
  "localHeaderOffset",
  "dataStart",
  "dataEnd",
  "crc32",
] as const;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1)
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export interface ResolvedLimits {
  readonly maxEntries: number;
  readonly maxExpandedBytes: bigint;
  readonly maxManifestBytes: bigint;
  readonly maxNameBytes: number;
  readonly maxRatio: bigint;
  readonly maxSpan: bigint;
}

function fail(
  code: ConstructorParameters<typeof ArchiveFormatError>[0],
): never {
  throw new ArchiveFormatError(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function resolveLimits(overrides?: LimitOverrides): ResolvedLimits {
  const maxEntries = overrides?.maxEntries ?? PRODUCTION_LIMITS.maxEntries;
  const maxExpandedBytes =
    overrides?.maxExpandedBytes ?? PRODUCTION_LIMITS.maxExpandedBytes;
  const maxManifestBytes =
    overrides?.maxManifestBytes ?? PRODUCTION_LIMITS.maxManifestBytes;
  const maxNameBytes =
    overrides?.maxNameBytes ?? PRODUCTION_LIMITS.maxNameBytes;
  const maxRatio = overrides?.maxRatio ?? PRODUCTION_LIMITS.maxRatio;
  if (
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 1 ||
    maxEntries > PRODUCTION_LIMITS.maxEntries
  )
    fail("entry_count");
  if (
    !Number.isSafeInteger(maxNameBytes) ||
    maxNameBytes < 1 ||
    maxNameBytes > PRODUCTION_LIMITS.maxNameBytes
  ) {
    fail("entry_bounds");
  }
  if (
    typeof maxExpandedBytes !== "bigint" ||
    maxExpandedBytes < 0n ||
    maxExpandedBytes > PRODUCTION_LIMITS.maxExpandedBytes
  ) {
    fail("entry_bounds");
  }
  if (
    typeof maxManifestBytes !== "bigint" ||
    maxManifestBytes < 0n ||
    maxManifestBytes > PRODUCTION_LIMITS.maxManifestBytes
  ) {
    fail("entry_bounds");
  }
  if (
    typeof maxRatio !== "bigint" ||
    maxRatio < 1n ||
    maxRatio > PRODUCTION_LIMITS.maxRatio
  )
    fail("entry_bounds");
  return Object.freeze({
    maxEntries,
    maxExpandedBytes,
    maxManifestBytes,
    maxNameBytes,
    maxRatio,
    maxSpan: maxExpandedBytes + maxManifestBytes,
  });
}

function takeSize(value: unknown, max: bigint): bigint {
  if (typeof value === "bigint") {
    if (value < 0n || value > max) fail("entry_bounds");
    return value;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    fail("entry_unsafe_integer");
  if (value < 0 || BigInt(value) > max) fail("entry_bounds");
  return BigInt(value);
}

function takeU32(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    fail("entry_unsafe_integer");
  if (value < 0 || value > 0xffffffff) fail("entry_bounds");
  return value;
}

/** STORE is ratio 1. Zero/zero is the only empty case. No divide-by-zero. */
function ratioOk(
  compressed: bigint,
  expanded: bigint,
  maxRatio: bigint,
): boolean {
  if (compressed === 0n) return expanded === 0n;
  return expanded <= compressed * maxRatio;
}

function classifyName(
  name: unknown,
  maxNameBytes: number,
): { kind: PlannedEntry["kind"]; entity?: EntityName; fileSha256?: string } {
  if (typeof name !== "string") fail("entry_name");
  if (name.length > maxNameBytes) fail("entry_name");
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) fail("entry_name");
  }
  if (name.endsWith("/")) fail("entry_directory");
  if (name.includes("\\") || name.includes("\u0000")) fail("entry_name");
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) fail("entry_name");
  const segments = name.split("/");
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  )
    fail("entry_name");
  if (name === "manifest.json") return { kind: "manifest" };
  const entityMatch = /^entities\/([a-z0-9_]+)\.ndjson$/.exec(name);
  if (entityMatch) {
    if (!ENTITY_SET.has(entityMatch[1]!)) fail("entry_name");
    return { kind: "entity", entity: entityMatch[1]! as EntityName };
  }
  const fileMatch = /^files\/([0-9a-f]{64})$/.exec(name);
  if (fileMatch) return { kind: "file", fileSha256: fileMatch[1] };
  fail("entry_name");
}

function modeOf(attributes: number): void {
  if ((attributes & 0x10) !== 0) fail("entry_directory");
  const format = (attributes >>> 16) & 0o170000;
  if (format === 0o120000) fail("entry_symlink");
  if (format === 0o040000) fail("entry_directory");
  if (format !== 0 && format !== 0o100000) fail("entry_special");
}

function planOne(raw: unknown, limits: ResolvedLimits): PlannedEntry {
  if (!isRecord(raw)) fail("entry_bounds");
  const allow = new Set<string>(ENTRY_KEYS);
  for (const key of Object.keys(raw)) {
    if (!allow.has(key)) fail("entry_unknown_field");
  }
  for (const key of ENTRY_KEYS) {
    if (!Object.hasOwn(raw, key)) fail("entry_bounds");
  }
  const meta = raw as unknown as CentralEntryMeta;
  const classified = classifyName(meta.name, limits.maxNameBytes);
  if (
    typeof meta.compressionMethod !== "number" ||
    !Number.isSafeInteger(meta.compressionMethod)
  ) {
    fail("entry_unsafe_integer");
  }
  if (meta.compressionMethod !== 0 && meta.compressionMethod !== 8)
    fail("entry_method");
  if (typeof meta.flags !== "number" || !Number.isSafeInteger(meta.flags))
    fail("entry_unsafe_integer");
  if (meta.flags < 0 || meta.flags > 0xffff) fail("entry_bounds");
  if ((meta.flags & 0x0001) !== 0 || (meta.flags & 0x0040) !== 0)
    fail("entry_encrypted");
  const attributes = takeU32(meta.externalFileAttributes);
  modeOf(attributes);
  const compressedBytes = takeSize(meta.compressedBytes, limits.maxSpan);
  const expandedBytes = takeSize(meta.expandedBytes, limits.maxExpandedBytes);
  const localHeaderOffset = takeSize(meta.localHeaderOffset, limits.maxSpan);
  const dataStart = takeSize(meta.dataStart, limits.maxSpan);
  const dataEnd = takeSize(meta.dataEnd, limits.maxSpan);
  if (dataStart < localHeaderOffset || dataEnd < dataStart)
    fail("entry_bounds");
  if (dataEnd - dataStart !== compressedBytes) fail("entry_bounds");
  if (classified.kind === "manifest" && expandedBytes > limits.maxManifestBytes)
    fail("entry_manifest_size");
  if (meta.compressionMethod === 0 && compressedBytes !== expandedBytes)
    fail("entry_ratio");
  if (!ratioOk(compressedBytes, expandedBytes, limits.maxRatio))
    fail("entry_ratio");
  return Object.freeze({
    name: meta.name,
    kind: classified.kind,
    entity: classified.entity,
    fileSha256: classified.fileSha256,
    compressionMethod: meta.compressionMethod,
    compressedBytes,
    expandedBytes,
    crc32: takeU32(meta.crc32),
    localHeaderOffset,
    dataStart,
    dataEnd,
  });
}

/**
 * One admission, then frozen. There is no later add/remove transition.
 * Claimed sizes are checked here; streamed totals are checked at the boundary.
 */
export class EntryBudget {
  readonly limits: ResolvedLimits;
  readonly entries: readonly PlannedEntry[];
  readonly totalCompressed: bigint;
  readonly totalExpanded: bigint;

  private constructor(
    limits: ResolvedLimits,
    entries: readonly PlannedEntry[],
    totalCompressed: bigint,
    totalExpanded: bigint,
  ) {
    this.limits = limits;
    this.entries = entries;
    this.totalCompressed = totalCompressed;
    this.totalExpanded = totalExpanded;
    Object.freeze(this);
  }

  static admit(
    rawEntries: readonly unknown[],
    overrides?: LimitOverrides,
  ): EntryBudget {
    if (!Array.isArray(rawEntries)) fail("entry_count");
    const limits = resolveLimits(overrides);
    if (rawEntries.length > limits.maxEntries) fail("entry_count");
    const entries = rawEntries.map((entry) => planOne(entry, limits));
    const names = new Set<string>();
    let manifestCount = 0;
    let totalCompressed = 0n;
    let totalExpanded = 0n;
    for (const entry of entries) {
      if (names.has(entry.name)) fail("entry_duplicate");
      names.add(entry.name);
      if (entry.kind === "manifest") manifestCount += 1;
      totalCompressed += entry.compressedBytes;
      totalExpanded += entry.expandedBytes;
    }
    if (manifestCount !== 1) fail("entry_manifest");
    if (totalExpanded > limits.maxExpandedBytes) fail("entry_budget");
    if (!ratioOk(totalCompressed, totalExpanded, limits.maxRatio))
      fail("entry_ratio");
    const ordered = [...entries].sort((a, b) =>
      a.localHeaderOffset < b.localHeaderOffset
        ? -1
        : a.localHeaderOffset > b.localHeaderOffset
          ? 1
          : 0,
    );
    for (let i = 0; i < ordered.length; i += 1) {
      for (let j = i + 1; j < ordered.length; j += 1) {
        if (ordered[j]!.localHeaderOffset >= ordered[i]!.dataEnd) break;
        fail("entry_overlap");
      }
    }
    return new EntryBudget(
      limits,
      Object.freeze(entries),
      totalCompressed,
      totalExpanded,
    );
  }
}

export function assertEntryBoundary(
  entry: PlannedEntry,
  actual: MeasuredEntry,
): void {
  if (
    typeof actual.compressedBytes !== "bigint" ||
    typeof actual.expandedBytes !== "bigint"
  ) {
    fail("entry_size_mismatch");
  }
  if (
    actual.compressedBytes !== entry.compressedBytes ||
    actual.expandedBytes !== entry.expandedBytes
  ) {
    fail("entry_size_mismatch");
  }
  if (
    typeof actual.crc32 !== "number" ||
    !Number.isSafeInteger(actual.crc32) ||
    actual.crc32 < 0 ||
    actual.crc32 > 0xffffffff ||
    actual.crc32 !== entry.crc32
  ) {
    fail("entry_crc_mismatch");
  }
  if (
    typeof actual.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(actual.sha256)
  )
    fail("entry_hash_mismatch");
  if (entry.kind === "file" && actual.sha256 !== entry.fileSha256)
    fail("entry_hash_mismatch");
}

export class StreamMeter {
  #crc = 0xffffffff;
  #hash = createHash("sha256");
  #bytes = 0n;
  #done = false;

  update(chunk: Uint8Array): void {
    if (this.#done) fail("stream_checksum_state");
    if (!(chunk instanceof Uint8Array)) fail("stream_type");
    let crc = this.#crc;
    for (let i = 0; i < chunk.length; i += 1)
      crc = CRC_TABLE[(crc ^ chunk[i]!) & 0xff]! ^ (crc >>> 8);
    this.#crc = crc >>> 0;
    this.#hash.update(chunk);
    this.#bytes += BigInt(chunk.byteLength);
  }

  finish(): {
    readonly crc32: number;
    readonly sha256: string;
    readonly bytes: bigint;
  } {
    if (this.#done) fail("stream_checksum_state");
    this.#done = true;
    return Object.freeze({
      crc32: (this.#crc ^ 0xffffffff) >>> 0,
      sha256: this.#hash.digest("hex"),
      bytes: this.#bytes,
    });
  }
}

export interface NdjsonOptions {
  signal?: AbortSignal;
  maxLineBytes?: number;
  maxExpandedBytes?: bigint;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) fail("stream_cancelled");
}

/**
 * One JSON object per LF-terminated line. Bytes, not code points.
 * A line that starts and ends in the current chunk is read from that chunk.
 * An unfinished line is copied into one owned buffer that grows geometrically
 * and never above maxLineBytes. Each new fragment is copied before the next
 * upstream read. The logical length is cleared after the object is emitted.
 * No view of an upstream chunk is kept as the pending line: producers may
 * reuse and mutate the same Uint8Array.
 *
 * A blocking upstream read is not cancelled here. The pinned adapter must stop
 * the read on AbortSignal. This helper checks the signal at chunk boundaries,
 * before each yield, and at final completion. It does not Promise.race the
 * source, so an ignored cancel is not a false end of stream.
 */
export async function* readNdjsonObjects(
  source: AsyncIterable<Uint8Array>,
  options?: NdjsonOptions,
): AsyncGenerator<unknown> {
  const signal = options?.signal;
  const maxLineBytes =
    options?.maxLineBytes ?? PRODUCTION_LIMITS.maxNdjsonLineBytes;
  const maxExpandedBytes =
    options?.maxExpandedBytes ?? PRODUCTION_LIMITS.maxExpandedBytes;
  if (
    !Number.isSafeInteger(maxLineBytes) ||
    maxLineBytes < 1 ||
    maxLineBytes > PRODUCTION_LIMITS.maxNdjsonLineBytes
  ) {
    fail("stream_line");
  }
  if (
    typeof maxExpandedBytes !== "bigint" ||
    maxExpandedBytes < 0n ||
    maxExpandedBytes > PRODUCTION_LIMITS.maxExpandedBytes
  ) {
    fail("stream_budget");
  }
  throwIfAborted(signal);
  let pendingBuf = new Uint8Array(0);
  let pendingLength = 0;
  let total = 0n;
  const prefix = new Uint8Array(3);
  let prefixLen = 0;
  const notePrefix = (chunk: Uint8Array): void => {
    let index = 0;
    while (prefixLen < 3 && index < chunk.length) {
      prefix[prefixLen] = chunk[index]!;
      prefixLen += 1;
      index += 1;
      if (
        prefixLen === 3 &&
        prefix[0] === 0xef &&
        prefix[1] === 0xbb &&
        prefix[2] === 0xbf
      )
        fail("stream_bom");
    }
  };

  const growPending = (need: number): void => {
    if (need > maxLineBytes) fail("stream_line");
    if (pendingBuf.length >= need) return;
    let cap =
      pendingBuf.length === 0 ? Math.min(256, maxLineBytes) : pendingBuf.length;
    while (cap < need) {
      cap =
        cap >= maxLineBytes || cap > maxLineBytes >> 1 ? maxLineBytes : cap * 2;
    }
    const grown = new Uint8Array(cap);
    if (pendingLength > 0) grown.set(pendingBuf.subarray(0, pendingLength), 0);
    pendingBuf = grown;
  };

  const appendFragment = (
    chunk: Uint8Array,
    offset: number,
    piece: number,
  ): void => {
    const need = pendingLength + piece;
    if (need > maxLineBytes) fail("stream_line");
    growPending(need);
    pendingBuf.set(chunk.subarray(offset, offset + piece), pendingLength);
    pendingLength = need;
  };

  const materialize = (line: Uint8Array): unknown => {
    if (line.byteLength === 0) fail("stream_blank");
    if (line.byteLength > maxLineBytes) fail("stream_line");
    for (let i = 0; i < line.length; i += 1) {
      if (line[i] === 0x0d) fail("stream_newline");
    }
    const next = total + BigInt(line.byteLength + 1);
    if (next > maxExpandedBytes) fail("stream_budget");
    total = next;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(line);
    } catch {
      fail("stream_utf8");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      fail("stream_json");
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      fail("stream_type");
    return parsed;
  };

  const consume = function* (chunk: Uint8Array): Generator<unknown> {
    let offset = 0;
    while (offset < chunk.length) {
      let end = offset;
      while (end < chunk.length && chunk[end] !== 0x0a) end += 1;
      const piece = end - offset;
      if (pendingLength + piece > maxLineBytes) fail("stream_line");
      if (end === chunk.length) {
        if (piece > 0) appendFragment(chunk, offset, piece);
        return;
      }
      const fromPending = pendingLength !== 0;
      let parsed: unknown;
      if (fromPending) {
        if (piece > 0) appendFragment(chunk, offset, piece);
        parsed = materialize(pendingBuf.subarray(0, pendingLength));
      } else {
        parsed = materialize(chunk.subarray(offset, end));
      }
      throwIfAborted(signal);
      yield parsed;
      if (fromPending) pendingLength = 0;
      offset = end + 1;
    }
  };

  try {
    for await (const chunk of source) {
      throwIfAborted(signal);
      if (!(chunk instanceof Uint8Array)) fail("stream_type");
      notePrefix(chunk);
      yield* consume(chunk);
    }
  } catch (error) {
    if (error instanceof ArchiveFormatError) throw error;
    if (signal?.aborted) fail("stream_cancelled");
    throw error;
  }
  if (prefixLen > 0 && prefixLen < 3 && total === 0n) {
    const bom = [0xef, 0xbb, 0xbf];
    let prefixOnly = true;
    for (let i = 0; i < prefixLen; i += 1)
      if (prefix[i] !== bom[i]) prefixOnly = false;
    if (prefixOnly) fail("stream_bom");
  }
  if (pendingLength !== 0) fail("stream_newline");
  throwIfAborted(signal);
}
