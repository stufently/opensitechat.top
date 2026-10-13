/**
 * Auxiliary ZIP32/ZIP64 envelope checks. Central-directory claims are supplied
 * by the caller (the reader passes yauzl metadata). This module reads local
 * headers, data descriptors, and end records. It does not inflate payloads.
 */
import {
  ArchiveFormatError,
  ENTITY_NAMES,
  PRODUCTION_LIMITS,
  type ArchiveErrorCode,
} from "../../../domain/src/portability/protocol/archive-types.js";

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_DESCRIPTOR = 0x08074b50;
const ZIP64_EXTRA = 0x0001;
const UNICODE_PATH_EXTRA = 0x7075;
const U32_MAX = 0xffffffff;
const U16_MAX = 0xffff;

const ENTITY_SET = new Set<string>(ENTITY_NAMES);

export interface EnvelopeClaim {
  readonly name: Uint8Array;
  readonly compressionMethod: number;
  readonly flags: number;
  readonly crc32: number;
  readonly compressedBytes: bigint;
  readonly expandedBytes: bigint;
  readonly localHeaderOffset: bigint;
  readonly externalFileAttributes: number;
}

export interface VerifiedEntryBounds {
  readonly name: string;
  readonly compressionMethod: 0 | 8;
  readonly flags: number;
  readonly crc32: number;
  readonly compressedBytes: bigint;
  readonly expandedBytes: bigint;
  readonly localHeaderOffset: bigint;
  readonly dataStart: bigint;
  readonly dataEnd: bigint;
  readonly descriptorEnd: bigint;
  readonly externalFileAttributes: number;
}

export interface RandomAccess {
  readonly size: bigint;
  readAt(offset: bigint, length: number): Buffer;
}

export function bufferAccess(bytes: Uint8Array): RandomAccess {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    size: BigInt(buf.length),
    readAt(offset, length) {
      const start = requireOffset(offset, buf.length);
      if (
        !Number.isSafeInteger(length) ||
        length < 0 ||
        start + length > buf.length
      )
        fail("entry_bounds");
      return buf.subarray(start, start + length);
    },
  };
}

function fail(code: ArchiveErrorCode): never {
  throw new ArchiveFormatError(code);
}

function requireOffset(offset: bigint, size: number | bigint): number {
  const limit = typeof size === "bigint" ? size : BigInt(size);
  if (offset < 0n || offset > limit) fail("entry_bounds");
  if (offset > BigInt(Number.MAX_SAFE_INTEGER)) fail("entry_unsafe_integer");
  return Number(offset);
}

function readExact(file: RandomAccess, offset: bigint, length: number): Buffer {
  if (!Number.isSafeInteger(length) || length < 0) fail("entry_bounds");
  if (offset < 0n || offset + BigInt(length) > file.size) fail("entry_bounds");
  const got = file.readAt(offset, length);
  if (!Buffer.isBuffer(got) || got.length !== length) fail("entry_bounds");
  return got;
}

function u16(buf: Buffer, offset: number): number {
  return buf.readUInt16LE(offset);
}

function u32(buf: Buffer, offset: number): number {
  return buf.readUInt32LE(offset) >>> 0;
}

function u64(buf: Buffer, offset: number): bigint {
  const lo = BigInt(buf.readUInt32LE(offset) >>> 0);
  const hi = BigInt(buf.readUInt32LE(offset + 4) >>> 0);
  return (hi << 32n) | lo;
}

function agree16(field: number, actual: bigint): void {
  if (field === U16_MAX) return;
  if (actual > BigInt(U16_MAX) || BigInt(field) !== actual)
    fail("entry_bounds");
}

function agree32(field: number, actual: bigint): void {
  if (field === U32_MAX) return;
  if (actual > BigInt(U32_MAX) || BigInt(field) !== actual)
    fail("entry_bounds");
}

function fitsFile(value: bigint, file: RandomAccess): void {
  if (value < 0n || value > file.size) fail("entry_bounds");
}

interface EndLayout {
  readonly entryCount: bigint;
  readonly centralOffset: bigint;
  readonly centralSize: bigint;
  readonly centralEnd: bigint;
  readonly eocdOffset: bigint;
}

function parseEnd(file: RandomAccess): EndLayout {
  if (file.size < 22n || file.size > BigInt(Number.MAX_SAFE_INTEGER))
    fail("entry_bounds");
  const size = Number(file.size);
  const window = Math.min(size, 22 + U16_MAX);
  const tail = readExact(file, BigInt(size - window), window);
  const hits: number[] = [];
  for (let rel = window - 22; rel >= 0; rel -= 1) {
    if (u32(tail, rel) !== SIG_EOCD) continue;
    const commentLength = u16(tail, rel + 20);
    if (rel + 22 + commentLength === window) hits.push(size - window + rel);
  }
  if (hits.length !== 1) fail("entry_bounds");
  const eocdOffset = hits[0]!;
  const eocd = readExact(file, BigInt(eocdOffset), 22);
  const disk = u16(eocd, 4);
  const cdDisk = u16(eocd, 6);
  const entriesHere16 = u16(eocd, 8);
  const entriesTotal16 = u16(eocd, 10);
  const cdSize32 = u32(eocd, 12);
  const cdOffset32 = u32(eocd, 16);
  const needsZip64 =
    disk === U16_MAX ||
    cdDisk === U16_MAX ||
    entriesHere16 === U16_MAX ||
    entriesTotal16 === U16_MAX ||
    cdSize32 === U32_MAX ||
    cdOffset32 === U32_MAX;
  if (!needsZip64) {
    if (disk !== 0 || cdDisk !== 0 || entriesHere16 !== entriesTotal16)
      fail("entry_bounds");
    const centralOffset = BigInt(cdOffset32);
    const centralSize = BigInt(cdSize32);
    const centralEnd = centralOffset + centralSize;
    if (centralEnd !== BigInt(eocdOffset)) fail("entry_bounds");
    return {
      entryCount: BigInt(entriesTotal16),
      centralOffset,
      centralSize,
      centralEnd,
      eocdOffset: BigInt(eocdOffset),
    };
  }
  if (eocdOffset < 20) fail("entry_bounds");
  const locatorOffset = eocdOffset - 20;
  const locator = readExact(file, BigInt(locatorOffset), 20);
  if (u32(locator, 0) !== SIG_ZIP64_LOCATOR) fail("entry_bounds");
  const locatorDisk = u32(locator, 4);
  const zip64Offset = u64(locator, 8);
  const totalDisks = u32(locator, 16);
  if (locatorDisk !== 0 || totalDisks !== 1) fail("entry_bounds");
  fitsFile(zip64Offset, file);
  if (zip64Offset + 56n > BigInt(locatorOffset)) fail("entry_bounds");
  const head = readExact(file, zip64Offset, 56);
  if (u32(head, 0) !== SIG_ZIP64_EOCD) fail("entry_bounds");
  const recordSize = u64(head, 4);
  if (recordSize < 44n) fail("entry_bounds");
  if (zip64Offset + 12n + recordSize !== BigInt(locatorOffset))
    fail("entry_bounds");
  const madeBy = u16(head, 12);
  const needed = u16(head, 14);
  if (needed < 45 || madeBy > U16_MAX) fail("entry_bounds");
  const disk64 = u32(head, 16);
  const cdDisk64 = u32(head, 20);
  const entriesHere = u64(head, 24);
  const entriesTotal = u64(head, 32);
  const centralSize = u64(head, 40);
  const centralOffset = u64(head, 48);
  if (disk64 !== 0 || cdDisk64 !== 0 || entriesHere !== entriesTotal)
    fail("entry_bounds");
  if (entriesTotal > BigInt(PRODUCTION_LIMITS.maxEntries)) fail("entry_count");
  // Classic EOCD fields are redundant once ZIP64 is present. Each one must be
  // the real value when it fits, or the ZIP64 sentinel. A disk number of 1 is
  // neither 0 nor 0xffff.
  if (disk !== 0 && disk !== U16_MAX) fail("entry_bounds");
  if (cdDisk !== 0 && cdDisk !== U16_MAX) fail("entry_bounds");
  agree16(entriesHere16, entriesHere);
  agree16(entriesTotal16, entriesTotal);
  agree32(cdSize32, centralSize);
  agree32(cdOffset32, centralOffset);
  const centralEnd = centralOffset + centralSize;
  if (centralEnd !== zip64Offset) fail("entry_bounds");
  fitsFile(centralOffset, file);
  fitsFile(centralEnd, file);
  return {
    entryCount: entriesTotal,
    centralOffset,
    centralSize,
    centralEnd,
    eocdOffset: BigInt(eocdOffset),
  };
}

interface CentralRecord {
  readonly name: Buffer;
  readonly method: number;
  readonly flags: number;
  readonly crc32: number;
  readonly compressedBytes: bigint;
  readonly expandedBytes: bigint;
  readonly localHeaderOffset: bigint;
  readonly externalFileAttributes: number;
  readonly zip64Descriptor: boolean;
  readonly next: bigint;
}

function rejectUnicode(extra: Buffer): void {
  let offset = 0;
  while (offset + 4 <= extra.length) {
    const id = u16(extra, offset);
    const size = u16(extra, offset + 2);
    if (offset + 4 + size > extra.length) fail("entry_bounds");
    if (id === UNICODE_PATH_EXTRA) fail("entry_name");
    offset += 4 + size;
  }
  if (offset !== extra.length) fail("entry_bounds");
}

function zip64Sizes(
  extra: Buffer,
  compressedIs64: boolean,
  expandedIs64: boolean,
  offsetIs64: boolean,
  diskIs64: boolean,
): { compressed?: bigint; expanded?: bigint; offset?: bigint; disk?: number } {
  let cursor = 0;
  let found = false;
  let compressed: bigint | undefined;
  let expanded: bigint | undefined;
  let headerOffset: bigint | undefined;
  let disk: number | undefined;
  while (cursor + 4 <= extra.length) {
    const id = u16(extra, cursor);
    const size = u16(extra, cursor + 2);
    const start = cursor + 4;
    const end = start + size;
    if (end > extra.length) fail("entry_bounds");
    if (id === UNICODE_PATH_EXTRA) fail("entry_name");
    if (id === ZIP64_EXTRA) {
      if (found) fail("entry_bounds");
      found = true;
      let pos = start;
      if (expandedIs64) {
        if (pos + 8 > end) fail("entry_bounds");
        expanded = u64(extra, pos);
        pos += 8;
      }
      if (compressedIs64) {
        if (pos + 8 > end) fail("entry_bounds");
        compressed = u64(extra, pos);
        pos += 8;
      }
      if (offsetIs64) {
        if (pos + 8 > end) fail("entry_bounds");
        headerOffset = u64(extra, pos);
        pos += 8;
      }
      if (diskIs64) {
        if (pos + 4 > end) fail("entry_bounds");
        disk = u32(extra, pos);
        pos += 4;
      }
      if (pos !== end) fail("entry_bounds");
    }
    cursor = end;
  }
  if (cursor !== extra.length) fail("entry_bounds");
  if ((compressedIs64 || expandedIs64 || offsetIs64 || diskIs64) && !found)
    fail("entry_bounds");
  return { compressed, expanded, offset: headerOffset, disk };
}

function readCentral(file: RandomAccess, offset: bigint): CentralRecord {
  const head = readExact(file, offset, 46);
  if (u32(head, 0) !== SIG_CENTRAL) fail("entry_bounds");
  const method = u16(head, 10);
  const flags = u16(head, 8);
  const crc32 = u32(head, 16);
  const compressed32 = u32(head, 20);
  const expanded32 = u32(head, 24);
  const nameLen = u16(head, 28);
  const extraLen = u16(head, 30);
  const commentLen = u16(head, 32);
  const disk = u16(head, 34);
  const external = u32(head, 38);
  const local32 = u32(head, 42);
  const needed = u16(head, 6);
  const name = readExact(file, offset + 46n, nameLen);
  const extra = readExact(file, offset + 46n + BigInt(nameLen), extraLen);
  rejectUnicode(extra);
  const compressedIs64 = compressed32 === U32_MAX;
  const expandedIs64 = expanded32 === U32_MAX;
  const offsetIs64 = local32 === U32_MAX;
  const diskIs64 = disk === U16_MAX;
  if (compressedIs64 || expandedIs64 || offsetIs64 || diskIs64) {
    if (needed < 45) fail("entry_bounds");
  }
  const zip64 = zip64Sizes(
    extra,
    compressedIs64,
    expandedIs64,
    offsetIs64,
    diskIs64,
  );
  if (!diskIs64 && disk !== 0) fail("entry_bounds");
  if (diskIs64 && zip64.disk !== 0) fail("entry_bounds");
  const compressedBytes = compressedIs64
    ? zip64.compressed
    : BigInt(compressed32);
  const expandedBytes = expandedIs64 ? zip64.expanded : BigInt(expanded32);
  const localHeaderOffset = offsetIs64 ? zip64.offset : BigInt(local32);
  if (
    compressedBytes === undefined ||
    expandedBytes === undefined ||
    localHeaderOffset === undefined
  ) {
    fail("entry_bounds");
  }
  const next = offset + 46n + BigInt(nameLen + extraLen + commentLen);
  return {
    name,
    method,
    flags,
    crc32,
    compressedBytes,
    expandedBytes,
    localHeaderOffset,
    externalFileAttributes: external,
    zip64Descriptor: compressedIs64 || expandedIs64,
    next,
  };
}

function asciiAllowlisted(name: Buffer): string {
  if (name.length === 0 || name.length > PRODUCTION_LIMITS.maxNameBytes)
    fail("entry_name");
  for (const byte of name) {
    if (byte < 0x20 || byte > 0x7e) fail("entry_name");
  }
  const text = name.toString("ascii");
  if (text.normalize("NFC") !== text) fail("entry_name");
  if (text.endsWith("/")) fail("entry_directory");
  if (text.includes("\\") || text.includes("\u0000")) fail("entry_name");
  if (text.startsWith("/") || /^[A-Za-z]:/.test(text)) fail("entry_name");
  const segments = text.split("/");
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  )
    fail("entry_name");
  if (text === "manifest.json") return text;
  const entity = /^entities\/([a-z0-9_]+)\.ndjson$/.exec(text);
  if (entity) {
    if (!ENTITY_SET.has(entity[1]!)) fail("entry_name");
    return text;
  }
  if (/^files\/[0-9a-f]{64}$/.test(text)) return text;
  fail("entry_name");
}

function modeOf(attributes: number): void {
  if ((attributes & 0x10) !== 0) fail("entry_directory");
  const format = (attributes >>> 16) & 0o170000;
  if (format === 0o120000) fail("entry_symlink");
  if (format === 0o040000) fail("entry_directory");
  if (format !== 0 && format !== 0o100000) fail("entry_special");
}

function flagsOf(flags: number): void {
  if (
    (flags & 0x0001) !== 0 ||
    (flags & 0x0040) !== 0 ||
    (flags & 0x2000) !== 0
  )
    fail("entry_encrypted");
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let i = 0; i < left.byteLength; i += 1)
    if (left[i] !== right[i]) return false;
  return true;
}

interface LocalResolved {
  readonly dataStart: bigint;
  readonly usesZip64Descriptor: boolean;
  readonly bit3: boolean;
}

function readLocal(
  file: RandomAccess,
  claim: EnvelopeClaim,
  central: CentralRecord,
): LocalResolved {
  const offset = claim.localHeaderOffset;
  const head = readExact(file, offset, 30);
  if (u32(head, 0) !== SIG_LOCAL) fail("entry_bounds");
  const needed = u16(head, 4);
  const flags = u16(head, 6);
  const method = u16(head, 8);
  const crc = u32(head, 14);
  const compressed32 = u32(head, 18);
  const expanded32 = u32(head, 22);
  const nameLen = u16(head, 26);
  const extraLen = u16(head, 28);
  const name = readExact(file, offset + 30n, nameLen);
  const extra = readExact(file, offset + 30n + BigInt(nameLen), extraLen);
  if (!sameBytes(name, central.name) || !sameBytes(name, claim.name))
    fail("entry_name");
  if (method !== central.method || method !== claim.compressionMethod)
    fail("entry_method");
  if (flags !== central.flags || flags !== claim.flags) fail("entry_bounds");
  flagsOf(flags);
  const bit3 = (flags & 0x0008) !== 0;
  const compressedIs64 = compressed32 === U32_MAX;
  const expandedIs64 = expanded32 === U32_MAX;
  if (compressedIs64 || expandedIs64) {
    if (needed < 45) fail("entry_bounds");
  }
  const zip64 = zip64Sizes(extra, compressedIs64, expandedIs64, false, false);
  if (!bit3) {
    if (crc >>> 0 !== central.crc32 >>> 0) fail("entry_crc_mismatch");
    const compressed = compressedIs64 ? zip64.compressed : BigInt(compressed32);
    const expanded = expandedIs64 ? zip64.expanded : BigInt(expanded32);
    if (
      compressed !== central.compressedBytes ||
      expanded !== central.expandedBytes
    )
      fail("entry_size_mismatch");
  } else if (crc >>> 0 !== 0 && crc >>> 0 !== central.crc32 >>> 0) {
    fail("entry_crc_mismatch");
  } else {
    if (
      !compressedIs64 &&
      compressed32 !== 0 &&
      compressed32 !== Number(central.compressedBytes & 0xffffffffn) >>> 0
    ) {
      fail("entry_size_mismatch");
    }
    if (
      !expandedIs64 &&
      expanded32 !== 0 &&
      expanded32 !== Number(central.expandedBytes & 0xffffffffn) >>> 0
    ) {
      fail("entry_size_mismatch");
    }
    if (
      compressedIs64 &&
      zip64.compressed !== undefined &&
      zip64.compressed !== 0n &&
      zip64.compressed !== central.compressedBytes
    ) {
      fail("entry_size_mismatch");
    }
    if (
      expandedIs64 &&
      zip64.expanded !== undefined &&
      zip64.expanded !== 0n &&
      zip64.expanded !== central.expandedBytes
    ) {
      fail("entry_size_mismatch");
    }
  }
  const dataStart = offset + 30n + BigInt(nameLen + extraLen);
  return {
    dataStart,
    usesZip64Descriptor: compressedIs64 || expandedIs64,
    bit3,
  };
}

function descriptorMatches(
  file: RandomAccess,
  at: bigint,
  zip64: boolean,
  crc: number,
  compressed: bigint,
  expanded: bigint,
): bigint | undefined {
  const width = zip64 ? 20 : 12;
  if (at + BigInt(width) > file.size) return undefined;
  const body = readExact(file, at, width);
  const gotCrc = u32(body, 0);
  const gotCompressed = zip64 ? u64(body, 4) : BigInt(u32(body, 4));
  const gotExpanded = zip64 ? u64(body, 12) : BigInt(u32(body, 8));
  if (
    gotCrc >>> 0 !== crc >>> 0 ||
    gotCompressed !== compressed ||
    gotExpanded !== expanded
  )
    return undefined;
  return at + BigInt(width);
}

function readDescriptor(
  file: RandomAccess,
  dataEnd: bigint,
  local: LocalResolved,
  central: CentralRecord,
): bigint {
  if (!local.bit3) return dataEnd;
  // yazl forceZip64Format writes a 64-bit descriptor while the local header
  // still has zero sizes, bit 3, and no ZIP64 extra. Central sentinels select
  // that width. Local 0xffffffff sentinels also select it.
  const zip64 = local.usesZip64Descriptor || central.zip64Descriptor;
  if (dataEnd + 4n <= file.size) {
    const sig = u32(readExact(file, dataEnd, 4), 0);
    if (sig === SIG_DESCRIPTOR) {
      const matched = descriptorMatches(
        file,
        dataEnd + 4n,
        zip64,
        central.crc32,
        central.compressedBytes,
        central.expandedBytes,
      );
      if (matched !== undefined) return matched;
    }
  }
  const direct = descriptorMatches(
    file,
    dataEnd,
    zip64,
    central.crc32,
    central.compressedBytes,
    central.expandedBytes,
  );
  if (direct === undefined) fail("entry_crc_mismatch");
  return direct;
}

function assertClaimAgrees(claim: EnvelopeClaim, central: CentralRecord): void {
  if (!sameBytes(claim.name, central.name)) fail("entry_name");
  if (claim.compressionMethod !== central.method) fail("entry_method");
  if (claim.flags !== central.flags) fail("entry_bounds");
  if (claim.crc32 >>> 0 !== central.crc32 >>> 0) fail("entry_crc_mismatch");
  if (
    claim.compressedBytes !== central.compressedBytes ||
    claim.expandedBytes !== central.expandedBytes
  ) {
    fail("entry_size_mismatch");
  }
  if (claim.localHeaderOffset !== central.localHeaderOffset)
    fail("entry_bounds");
  if (
    claim.externalFileAttributes >>> 0 !==
    central.externalFileAttributes >>> 0
  )
    fail("entry_bounds");
}

/**
 * Verify end-of-central-directory geometry, single-disk ZIP64 sentinels, and
 * redundant local headers against caller-supplied central claims.
 * Ranges of local header, payload, and data descriptor must tile [0, cd) with
 * no gaps or overlaps, and the central directory must tile through EOF.
 */
export function verifyArchiveEnvelope(
  file: RandomAccess,
  claims: readonly EnvelopeClaim[],
): readonly VerifiedEntryBounds[] {
  if (!Array.isArray(claims)) fail("entry_count");
  if (
    file.size >
    PRODUCTION_LIMITS.maxExpandedBytes + PRODUCTION_LIMITS.maxManifestBytes
  )
    fail("entry_budget");
  const end = parseEnd(file);
  if (end.entryCount !== BigInt(claims.length)) fail("entry_count");
  if (claims.length > PRODUCTION_LIMITS.maxEntries) fail("entry_count");
  const seen = new Set<string>();
  const verified: VerifiedEntryBounds[] = [];
  let cursor = end.centralOffset;
  for (const claim of claims) {
    if (cursor >= end.centralEnd) fail("entry_bounds");
    const central = readCentral(file, cursor);
    cursor = central.next;
    assertClaimAgrees(claim, central);
    const text = asciiAllowlisted(central.name);
    if (seen.has(text)) fail("entry_duplicate");
    seen.add(text);
    modeOf(central.externalFileAttributes);
    flagsOf(central.flags);
    if (central.method !== 0 && central.method !== 8) fail("entry_method");
    if (
      !Number.isSafeInteger(claim.crc32) ||
      claim.crc32 < 0 ||
      claim.crc32 > U32_MAX
    )
      fail("entry_unsafe_integer");
    if (
      !Number.isSafeInteger(claim.flags) ||
      claim.flags < 0 ||
      claim.flags > U16_MAX
    )
      fail("entry_bounds");
    if (!Number.isSafeInteger(claim.compressionMethod))
      fail("entry_unsafe_integer");
    if (
      !Number.isSafeInteger(claim.externalFileAttributes) ||
      claim.externalFileAttributes < 0 ||
      claim.externalFileAttributes > U32_MAX
    ) {
      fail("entry_unsafe_integer");
    }
    const local = readLocal(file, claim, central);
    if (local.dataStart + central.compressedBytes > end.centralOffset)
      fail("entry_bounds");
    const dataEnd = local.dataStart + central.compressedBytes;
    const descriptorEnd = readDescriptor(file, dataEnd, local, central);
    if (descriptorEnd > end.centralOffset) fail("entry_overlap");
    verified.push(
      Object.freeze({
        name: text,
        compressionMethod: central.method as 0 | 8,
        flags: central.flags,
        crc32: central.crc32 >>> 0,
        compressedBytes: central.compressedBytes,
        expandedBytes: central.expandedBytes,
        localHeaderOffset: central.localHeaderOffset,
        dataStart: local.dataStart,
        dataEnd,
        descriptorEnd,
        externalFileAttributes: central.externalFileAttributes >>> 0,
      }),
    );
  }
  if (cursor !== end.centralEnd) fail("entry_bounds");
  const ordered = [...verified].sort((a, b) =>
    a.localHeaderOffset < b.localHeaderOffset
      ? -1
      : a.localHeaderOffset > b.localHeaderOffset
        ? 1
        : 0,
  );
  let expect = 0n;
  for (const entry of ordered) {
    if (entry.localHeaderOffset < expect) fail("entry_overlap");
    if (entry.localHeaderOffset !== expect) fail("entry_bounds");
    if (
      entry.dataStart < entry.localHeaderOffset ||
      entry.dataEnd < entry.dataStart ||
      entry.descriptorEnd < entry.dataEnd
    ) {
      fail("entry_bounds");
    }
    if (entry.descriptorEnd > end.centralOffset) fail("entry_overlap");
    expect = entry.descriptorEnd;
  }
  if (expect !== end.centralOffset) fail("entry_bounds");
  if (end.eocdOffset < end.centralEnd || file.size < end.eocdOffset + 22n)
    fail("entry_bounds");
  return Object.freeze(verified);
}
