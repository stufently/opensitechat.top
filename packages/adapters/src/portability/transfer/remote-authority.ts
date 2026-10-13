import { createHash, timingSafeEqual } from "node:crypto";
import { DomainError } from "../../../../contracts/src/common.js";
import type {
  MigrationAuthorityPort,
  MigrationAuthorityRequest,
  MigrationSourceBinding,
  MigrationSourceProof,
} from "../../../../domain/src/ports/migration-authority.js";
import type {
  TombstoneIntent,
  TombstoneReceipt,
  TombstoneRecord,
} from "../../../../domain/src/ports/tombstones.js";
import {
  parseTransferSourceProof,
  sameTransferProofExceptThrough,
} from "./read-authority.js";
import {
  normalizeTransferOrigin,
  type SafeTransferHttps,
} from "./safe-https.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const CURSOR_RE = /^(0|[1-9][0-9]{0,19})$/;
const INSTANT_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;
const CREDENTIAL_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/;
const MAX_U64 = 18446744073709551615n;
const PROOF_CAP = 64 * 1024;
const MAX_LINE = 1024 * 1024;
const MONTH_DAYS = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const INTENT_KEYS = [
  "command_key_id",
  "deleted_command_hashes",
  "id",
  "origin_id",
  "requested_at",
  "subject",
  "version",
  "workspace_id",
] as const;
const RECEIPT_KEYS = ["cursor", "digest", "ledger_id"] as const;

function unavailable(): DomainError {
  return new DomainError(503, "TRANSFER_SOURCE_UNAVAILABLE");
}

function rejected(): DomainError {
  return new DomainError(409, "REPLAY_REQUIRED");
}

function invalidRequest(): DomainError {
  return new DomainError(400, "TRANSFER_REQUEST_INVALID");
}

function asTransport(error: unknown): DomainError {
  if (
    error instanceof DomainError &&
    Number.isInteger(error.status) &&
    error.status >= 400 &&
    error.status <= 599 &&
    typeof error.code === "string" &&
    /^[A-Z0-9_]{1,64}$/.test(error.code)
  ) {
    return error;
  }
  return unavailable();
}

function isLeap(year: number): boolean {
  if (year % 400 === 0) return true;
  if (year % 100 === 0) return false;
  return year % 4 === 0;
}

function isInstant(value: unknown): value is string {
  if (typeof value !== "string" || !INSTANT_RE.test(value)) return false;
  const match = INSTANT_RE.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59)
    return false;
  let days = MONTH_DAYS[month];
  if (month === 2 && isLeap(year)) days = 29;
  return days !== undefined && day >= 1 && day <= days;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && HASH_RE.test(value);
}

function cursorValue(value: unknown): bigint | undefined {
  if (typeof value !== "string" || !CURSOR_RE.test(value)) return undefined;
  const parsed = BigInt(value);
  if (parsed > MAX_U64) return undefined;
  return parsed;
}

function cursorCmp(left: string, right: string): number {
  const a = BigInt(left);
  const b = BigInt(right);
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function readClosed(
  input: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    throw rejected();
  const object = input as object;
  const prototype = Object.getPrototypeOf(object);
  if (prototype !== Object.prototype && prototype !== null) throw rejected();
  if (Object.getOwnPropertySymbols(object).length !== 0) throw rejected();
  const names = Object.getOwnPropertyNames(object);
  if (names.length !== keys.length) throw rejected();
  const present = new Set(names);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (!present.has(key)) throw rejected();
    const desc = Object.getOwnPropertyDescriptor(object, key);
    if (
      desc === undefined ||
      desc.enumerable !== true ||
      !Object.hasOwn(desc, "value")
    ) {
      throw rejected();
    }
    out[key] = desc.value;
  }
  return out;
}

export function freezeTransferProof(
  proof: MigrationSourceProof,
): MigrationSourceProof {
  const parsed = parseTransferSourceProof(proof);
  return Object.freeze({
    retirementId: parsed.retirementId,
    sourceArtifactId: parsed.sourceArtifactId,
    archiveObjectId: parsed.archiveObjectId,
    archiveHash: parsed.archiveHash,
    targetWorkspaceId: parsed.targetWorkspaceId,
    sourceWorkspaceId: parsed.sourceWorkspaceId,
    sourceOriginId: parsed.sourceOriginId,
    sourceLedgerId: parsed.sourceLedgerId,
    requiredFrom: parsed.requiredFrom,
    snapshotAt: parsed.snapshotAt,
    snapshotHead: Object.freeze({
      cursor: parsed.snapshotHead.cursor,
      digest: parsed.snapshotHead.digest,
    }),
    through: Object.freeze({
      cursor: parsed.through.cursor,
      digest: parsed.through.digest,
    }),
    sourceGateId: parsed.sourceGateId,
  });
}

function proofsEqual(
  left: MigrationSourceProof,
  right: MigrationSourceProof,
): boolean {
  return (
    sameTransferProofExceptThrough(left, right) &&
    left.through.cursor === right.through.cursor &&
    left.through.digest === right.through.digest
  );
}

function assertThroughAdvance(
  enrolled: MigrationSourceProof,
  actual: MigrationSourceProof,
): void {
  if (!sameTransferProofExceptThrough(enrolled, actual)) throw rejected();
  const order = cursorCmp(actual.through.cursor, enrolled.through.cursor);
  if (order < 0) throw rejected();
  if (order === 0 && actual.through.digest !== enrolled.through.digest)
    throw rejected();
}

function hashesEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  return timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

async function readLimited(
  body: AsyncIterable<Uint8Array>,
  cap: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const iterator = body[Symbol.asyncIterator]();
  const parts: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal?.aborted) throw unavailable();
      const step = await iterator.next();
      if (step.done) break;
      const chunk = Buffer.from(step.value);
      total += chunk.length;
      if (total > cap) throw unavailable();
      if (chunk.length > 0) parts.push(chunk);
    }
    if (signal?.aborted) throw unavailable();
  } catch (error) {
    throw asTransport(error);
  } finally {
    await iterator.return?.().catch(() => undefined);
  }
  if (parts.length === 0) return Buffer.alloc(0);
  if (parts.length === 1) return parts[0]!;
  return Buffer.concat(parts);
}

export async function fetchTransferProof(
  https: SafeTransferHttps,
  origin: string,
  credential: string,
  signal?: AbortSignal,
): Promise<MigrationSourceProof> {
  let body: AsyncIterable<Uint8Array>;
  try {
    body = await https.request(origin, "proof", credential, undefined, signal);
  } catch (error) {
    throw asTransport(error);
  }
  const bytes = await readLimited(body, PROOF_CAP, signal);
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    throw unavailable();
  }
  try {
    return parseTransferSourceProof(parsed);
  } catch {
    throw unavailable();
  }
}

export async function confirmTransferCurrent(
  https: SafeTransferHttps,
  origin: string,
  credential: string,
  proof: MigrationSourceProof,
  signal?: AbortSignal,
): Promise<void> {
  let body: AsyncIterable<Uint8Array>;
  try {
    body = await https.request(origin, "current", credential, proof, signal);
  } catch (error) {
    throw asTransport(error);
  }
  const bytes = await readLimited(body, PROOF_CAP, signal);
  if (bytes.length !== 0) throw unavailable();
  if (signal?.aborted) throw unavailable();
}

function parseSubject(input: unknown): TombstoneIntent["subject"] {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    throw rejected();
  const kind = Object.getOwnPropertyDescriptor(input, "kind")?.value;
  if (kind === "workspace") {
    readClosed(input, ["kind"]);
    return { kind: "workspace" };
  }
  if (kind === "visitor") {
    const raw = readClosed(input, ["kind", "visitor_id"]);
    if (!isUuid(raw.visitor_id)) throw rejected();
    return { kind: "visitor", visitor_id: raw.visitor_id };
  }
  if (kind === "range") {
    const raw = readClosed(input, [
      "conversation_id",
      "cutoff",
      "kind",
      "through_seq",
    ]);
    if (!isUuid(raw.conversation_id) || !isInstant(raw.cutoff))
      throw rejected();
    if (cursorValue(raw.through_seq) === undefined) throw rejected();
    return {
      kind: "range",
      conversation_id: raw.conversation_id,
      cutoff: raw.cutoff,
      through_seq: raw.through_seq as string,
    };
  }
  throw rejected();
}

function parseRecord(
  input: unknown,
  proof: MigrationSourceProof,
  previous: bigint,
): { record: TombstoneRecord; cursor: bigint } {
  const raw = readClosed(input, ["intent", "receipt"]);
  const intentRaw = readClosed(raw.intent, INTENT_KEYS);
  const receiptRaw = readClosed(raw.receipt, RECEIPT_KEYS);
  if (intentRaw.version !== 1) throw rejected();
  if (!isUuid(intentRaw.id) || !isUuid(intentRaw.command_key_id))
    throw rejected();
  if (!isUuid(intentRaw.origin_id) || !isUuid(intentRaw.workspace_id))
    throw rejected();
  if (!isInstant(intentRaw.requested_at)) throw rejected();
  if (!Array.isArray(intentRaw.deleted_command_hashes)) throw rejected();
  if (
    Object.getOwnPropertySymbols(intentRaw.deleted_command_hashes).length !== 0
  )
    throw rejected();
  const hashes: string[] = [];
  for (
    let index = 0;
    index < intentRaw.deleted_command_hashes.length;
    index += 1
  ) {
    if (!Object.hasOwn(intentRaw.deleted_command_hashes, index))
      throw rejected();
    const hash = intentRaw.deleted_command_hashes[index];
    if (!isHash(hash)) throw rejected();
    hashes.push(hash);
  }
  if (intentRaw.workspace_id !== proof.sourceWorkspaceId) throw rejected();
  if (intentRaw.origin_id !== proof.sourceOriginId) throw rejected();
  if (
    !isUuid(receiptRaw.ledger_id) ||
    receiptRaw.ledger_id !== proof.sourceLedgerId
  )
    throw rejected();
  const cursor = cursorValue(receiptRaw.cursor);
  if (cursor === undefined || cursor <= 0n || cursor <= previous)
    throw rejected();
  if (cursorCmp(receiptRaw.cursor as string, proof.through.cursor) > 0)
    throw rejected();
  if (!isHash(receiptRaw.digest)) throw rejected();
  const intent: TombstoneIntent = {
    version: 1,
    id: intentRaw.id,
    origin_id: intentRaw.origin_id,
    workspace_id: intentRaw.workspace_id,
    requested_at: intentRaw.requested_at,
    subject: parseSubject(intentRaw.subject),
    command_key_id: intentRaw.command_key_id,
    deleted_command_hashes: hashes,
  };
  const receipt: TombstoneReceipt = {
    ledger_id: receiptRaw.ledger_id,
    cursor: receiptRaw.cursor as string,
    digest: receiptRaw.digest,
  };
  return {
    record: Object.freeze({
      intent: Object.freeze({
        ...intent,
        subject: Object.freeze(intent.subject),
        deleted_command_hashes: hashes,
      }),
      receipt: Object.freeze(receipt),
    }),
    cursor,
  };
}

function decodeLine(line: Buffer): unknown {
  if (line.length === 0 || line[line.length - 1] !== 0x0a) throw rejected();
  if (line.length > MAX_LINE) throw rejected();
  const body = line.subarray(0, line.length - 1);
  if (body.length === 0) throw rejected();
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    throw rejected();
  }
  if (text.trim().length === 0) throw rejected();
  try {
    return JSON.parse(text);
  } catch {
    throw rejected();
  }
}

type Phase = "proof" | "records" | "end";

class LineAssembler {
  #pending = Buffer.alloc(0);

  push(chunk: Uint8Array): Buffer[] {
    const data =
      this.#pending.length === 0
        ? Buffer.from(chunk)
        : Buffer.concat([this.#pending, Buffer.from(chunk)]);
    const lines: Buffer[] = [];
    let start = 0;
    for (let index = 0; index < data.length; index += 1) {
      if (data[index] !== 0x0a) continue;
      const line = data.subarray(start, index + 1);
      if (line.length > MAX_LINE) throw rejected();
      lines.push(Buffer.from(line));
      start = index + 1;
    }
    this.#pending = Buffer.from(data.subarray(start));
    if (this.#pending.length > MAX_LINE) throw rejected();
    return lines;
  }

  finish(): void {
    if (this.#pending.length !== 0) throw rejected();
  }
}

class RemoteSourceBinding implements MigrationSourceBinding {
  readonly proof: MigrationSourceProof;
  readonly #https: SafeTransferHttps;
  readonly #origin: string;
  readonly #credential: string;
  readonly #abort = new AbortController();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #iterators = new Set<AsyncIterator<TombstoneRecord>>();
  #closed = false;
  #closing: Promise<void> | undefined;
  #detachCaller: () => void;

  constructor(
    https: SafeTransferHttps,
    origin: string,
    credential: string,
    proof: MigrationSourceProof,
    signal: AbortSignal | undefined,
  ) {
    this.#https = https;
    this.#origin = origin;
    this.#credential = credential;
    this.proof = freezeTransferProof(proof);
    this.#detachCaller = () => undefined;
    if (signal !== undefined) {
      const onCaller = () => this.#abort.abort();
      if (signal.aborted) this.#abort.abort();
      else signal.addEventListener("abort", onCaller);
      this.#detachCaller = () => signal.removeEventListener("abort", onCaller);
    }
  }

  records(): AsyncIterable<TombstoneRecord> {
    if (this.#closed || this.#abort.signal.aborted) throw rejected();
    const child = new AbortController();
    const onParent = () => child.abort();
    this.#abort.signal.addEventListener("abort", onParent);
    const detach = () =>
      this.#abort.signal.removeEventListener("abort", onParent);
    const generated = this.#read(child.signal, detach);
    const inner = generated[Symbol.asyncIterator]();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      detach();
      this.#iterators.delete(iterator);
    };
    const iterator: AsyncIterator<TombstoneRecord> = {
      next: async () => {
        if (finished || this.#closed) {
          finish();
          throw rejected();
        }
        try {
          const step = await inner.next();
          if (step.done) finish();
          return step;
        } catch (error) {
          finish();
          throw error;
        }
      },
      return: async (value) => {
        finish();
        child.abort();
        await inner.return?.(value);
        return { done: true as const, value };
      },
      throw: async (error) => {
        finish();
        child.abort();
        if (inner.throw) return inner.throw(error);
        throw error;
      },
    };
    this.#iterators.add(iterator);
    return { [Symbol.asyncIterator]: () => iterator };
  }

  async assertCurrent(): Promise<void> {
    if (this.#closed || this.#abort.signal.aborted) throw rejected();
    await this.#track(
      confirmTransferCurrent(
        this.#https,
        this.#origin,
        this.#credential,
        this.proof,
        this.#abort.signal,
      ),
    );
    if (this.#closed || this.#abort.signal.aborted) throw rejected();
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#detachCaller();
    this.#abort.abort();
    const iterators = [...this.#iterators];
    this.#closing = (async () => {
      // Abort is the expected result for owned operations; wait for their
      // actual settlement instead of treating cancellation as failed drain.
      await Promise.allSettled(
        iterators.map((iterator) => iterator.return?.()),
      );
      while (this.#pending.size) await Promise.allSettled([...this.#pending]);
      this.#iterators.clear();
    })();
    return this.#closing;
  }

  async *#read(
    signal: AbortSignal,
    detach: () => void,
  ): AsyncGenerator<TombstoneRecord> {
    let resolveLife!: () => void;
    const life = new Promise<void>((resolve) => {
      resolveLife = resolve;
    });
    const tracked = this.#track(life);
    const assembler = new LineAssembler();
    const hash = createHash("sha256");
    let phase: Phase = "proof";
    let count = 0;
    let previous = 0n;
    let body: AsyncIterator<Uint8Array> | undefined;
    try {
      if (this.#closed || signal.aborted) throw rejected();
      const opened = await this.#https.request(
        this.#origin,
        "records",
        this.#credential,
        this.proof,
        signal,
      );
      body = opened[Symbol.asyncIterator]();
      while (true) {
        if (this.#closed || signal.aborted) throw rejected();
        const step = await body.next();
        if (step.done) break;
        if (this.#closed || signal.aborted) throw rejected();
        for (const line of assembler.push(step.value)) {
          if (phase === "end") throw rejected();
          if (phase === "proof") {
            const parsed = readClosed(decodeLine(line), ["kind", "proof"]);
            if (parsed.kind !== "proof") throw rejected();
            let streamed: MigrationSourceProof;
            try {
              streamed = parseTransferSourceProof(parsed.proof);
            } catch {
              throw rejected();
            }
            if (!proofsEqual(this.proof, streamed)) throw rejected();
            phase = "records";
            continue;
          }
          const parsed = decodeLine(line);
          const kind = (parsed as { kind?: unknown }).kind;
          if (kind === "end") {
            const end = readClosed(parsed, ["count", "kind", "sha256"]);
            if (end.kind !== "end") throw rejected();
            if (
              typeof end.count !== "number" ||
              !Number.isSafeInteger(end.count) ||
              end.count !== count
            ) {
              throw rejected();
            }
            if (typeof end.sha256 !== "string" || !HASH_RE.test(end.sha256))
              throw rejected();
            if (!hashesEqual(hash.digest("hex"), end.sha256)) throw rejected();
            phase = "end";
            continue;
          }
          const row = readClosed(parsed, ["kind", "record"]);
          if (row.kind !== "record") throw rejected();
          hash.update(line);
          const next = count + 1;
          if (!Number.isSafeInteger(next)) throw rejected();
          const parsedRecord = parseRecord(row.record, this.proof, previous);
          previous = parsedRecord.cursor;
          count = next;
          if (this.#closed || signal.aborted) throw rejected();
          yield parsedRecord.record;
          if (this.#closed || signal.aborted) throw rejected();
        }
      }
      assembler.finish();
      if (phase !== "end" || this.#closed || signal.aborted) throw rejected();
    } catch (error) {
      throw asTransport(error);
    } finally {
      detach();
      if (body !== undefined) await body.return?.().catch(() => undefined);
      resolveLife();
      await tracked.catch(() => undefined);
    }
  }

  #track<T>(promise: Promise<T>): Promise<T> {
    let wrapper!: Promise<T>;
    wrapper = promise.finally(() => {
      this.#pending.delete(wrapper);
    });
    this.#pending.add(wrapper);
    return wrapper;
  }
}

export class RemoteProjectMigrationAuthority implements MigrationAuthorityPort {
  readonly #https: SafeTransferHttps;
  readonly #origin: string;
  readonly #credential: string;
  readonly #proof: MigrationSourceProof;

  constructor(
    https: SafeTransferHttps,
    enrollment: {
      sourceUrl: string;
      credential: string;
      proof: MigrationSourceProof;
    },
  ) {
    if (
      https === null ||
      typeof https !== "object" ||
      typeof https.request !== "function"
    ) {
      throw unavailable();
    }
    let origin: string;
    try {
      if (typeof enrollment?.sourceUrl !== "string") throw invalidRequest();
      origin = normalizeTransferOrigin(enrollment.sourceUrl);
    } catch (error) {
      throw asTransport(error);
    }
    if (
      typeof enrollment.credential !== "string" ||
      !CREDENTIAL_RE.test(enrollment.credential)
    ) {
      throw invalidRequest();
    }
    let proof: MigrationSourceProof;
    try {
      proof = parseTransferSourceProof(enrollment.proof);
    } catch (error) {
      throw asTransport(error);
    }
    this.#https = https;
    this.#origin = origin;
    this.#credential = enrollment.credential;
    this.#proof = freezeTransferProof(proof);
  }

  async acquire(
    input: MigrationAuthorityRequest,
  ): Promise<MigrationSourceBinding> {
    if (
      input === null ||
      typeof input !== "object" ||
      input.targetWorkspaceId !== this.#proof.targetWorkspaceId ||
      input.archiveObjectId !== this.#proof.archiveObjectId ||
      input.archiveHash !== this.#proof.archiveHash
    ) {
      throw new DomainError(409, "TRANSFER_SCOPE_REJECTED");
    }
    if (
      input.signal !== undefined &&
      (typeof input.signal !== "object" ||
        typeof input.signal.aborted !== "boolean")
    ) {
      throw invalidRequest();
    }
    if (input.signal?.aborted) throw unavailable();
    const actual = await fetchTransferProof(
      this.#https,
      this.#origin,
      this.#credential,
      input.signal,
    );
    assertThroughAdvance(this.#proof, actual);
    await confirmTransferCurrent(
      this.#https,
      this.#origin,
      this.#credential,
      actual,
      input.signal,
    );
    if (input.signal?.aborted) throw unavailable();
    return new RemoteSourceBinding(
      this.#https,
      this.#origin,
      this.#credential,
      actual,
      input.signal,
    );
  }
}
