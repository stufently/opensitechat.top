import { createHash } from "node:crypto";
import type {
  TombstoneIntent,
  TombstoneReceipt,
  TombstoneRecord,
} from "../ports/tombstones.js";

/**
 * Domain separator for target intent ids. Version 8 marks this SHA-256
 * truncation; the RFC variant bits stay in the UUID.
 */
export const MAPPED_INTENT_ID_DOMAIN =
  "opensitechat.portability.mapped-tombstone.v1";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.(\d{1,6}))?Z$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const CURSOR_RE = /^(0|[1-9][0-9]{0,39})$/;
const SEQ_RE = /^(0|[1-9][0-9]{0,18})$/;
const SEQ_MAX = "9223372036854775807";
const HASH_LIMIT = 1000;
const MONTH_DAYS = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

const INTENT_KEYS = [
  "version",
  "id",
  "origin_id",
  "workspace_id",
  "requested_at",
  "subject",
  "command_key_id",
  "deleted_command_hashes",
] as const;
const RECEIPT_KEYS = ["ledger_id", "cursor", "digest"] as const;
const RECORD_KEYS = ["intent", "receipt"] as const;

export const MappedIntentCodes = {
  erased: "SOURCE_WORKSPACE_ERASED",
  origin: "SOURCE_ORIGIN_MISMATCH",
  ledger: "SOURCE_LEDGER_MISMATCH",
  invalid: "MAPPED_INTENT_INVALID",
  lookup: "MAPPED_LOOKUP_INVALID",
} as const;

export type MappedIntentCode =
  (typeof MappedIntentCodes)[keyof typeof MappedIntentCodes];

export class MappedIntentError extends Error {
  readonly code: MappedIntentCode;
  constructor(code: MappedIntentCode) {
    super(code);
    this.name = "MappedIntentError";
    this.code = code;
  }
}

export type MappedIntentPins = {
  readonly sourceWorkspaceId: string;
  readonly sourceOriginId: string;
  readonly sourceLedgerId: string;
  readonly targetWorkspaceId: string;
  readonly targetOriginId: string;
  readonly targetCommandKeyId: string;
  readonly importJobId: string;
  readonly requestedAt: string;
};

export type MappedLookupEntity = "visitors" | "conversations";

export type IdLookupResult =
  | { readonly kind: "mapped"; readonly id: string }
  | { readonly kind: "outside_archive" };

export interface IdLookup {
  resolve(
    entity: MappedLookupEntity,
    sourceId: string,
  ): Promise<IdLookupResult>;
}

export type MappedIntentAssociation = {
  readonly importJobId: string;
  readonly sourceIntentId: string;
  readonly sourceRequestedAt: string;
  readonly sourceReceipt: TombstoneReceipt;
};

export type MappedIntentResult =
  | {
      readonly kind: "intent";
      readonly intent: TombstoneIntent;
      readonly association: MappedIntentAssociation;
    }
  | {
      readonly kind: "skipped";
      readonly reason: "other_workspace" | "outside_archive";
    };

type ReadySubject =
  | { readonly entity: "visitors"; readonly sourceId: string }
  | {
      readonly entity: "conversations";
      readonly sourceId: string;
      readonly cutoff: string;
      readonly throughSeq: string;
    };

function fail(code: MappedIntentCode): never {
  throw new MappedIntentError(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const present = Object.keys(value);
  if (present.length !== keys.length) return false;
  return keys.every((key) => Object.hasOwn(value, key));
}

function uuid(value: unknown): string {
  if (typeof value !== "string" || !UUID_RE.test(value))
    fail(MappedIntentCodes.invalid);
  return value;
}

function gregorianDayCount(year: number, month: number): number {
  if (month !== 2) return MONTH_DAYS[month] ?? 0;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return leap ? 29 : 28;
}

function timestamp(value: unknown): string {
  if (typeof value !== "string" || !TS_RE.test(value))
    fail(MappedIntentCodes.invalid);
  const match = TS_RE.exec(value);
  if (!match) fail(MappedIntentCodes.invalid);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > gregorianDayCount(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    fail(MappedIntentCodes.invalid);
  }
  return value;
}

function cursor(value: unknown): string {
  if (typeof value !== "string" || !CURSOR_RE.test(value))
    fail(MappedIntentCodes.invalid);
  return value;
}

function throughSeq(value: unknown): string {
  if (typeof value !== "string" || !SEQ_RE.test(value))
    fail(MappedIntentCodes.invalid);
  if (value.length === SEQ_MAX.length && value > SEQ_MAX)
    fail(MappedIntentCodes.invalid);
  return value;
}

function hashes(value: unknown): void {
  if (!Array.isArray(value) || value.length > HASH_LIMIT)
    fail(MappedIntentCodes.invalid);
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !HASH_RE.test(item) || seen.has(item))
      fail(MappedIntentCodes.invalid);
    seen.add(item);
  }
}

function mappedIntentId(
  importJobId: string,
  sourceIntentId: string,
  targetWorkspaceId: string,
): string {
  const digest = createHash("sha256")
    .update(MAPPED_INTENT_ID_DOMAIN, "utf8")
    .update("\0", "utf8")
    .update(importJobId, "utf8")
    .update("\0", "utf8")
    .update(sourceIntentId, "utf8")
    .update("\0", "utf8")
    .update(targetWorkspaceId, "utf8")
    .digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function pinsOf(input: MappedIntentPins): MappedIntentPins {
  if (!isRecord(input)) fail(MappedIntentCodes.invalid);
  return {
    sourceWorkspaceId: uuid(input.sourceWorkspaceId),
    sourceOriginId: uuid(input.sourceOriginId),
    sourceLedgerId: uuid(input.sourceLedgerId),
    targetWorkspaceId: uuid(input.targetWorkspaceId),
    targetOriginId: uuid(input.targetOriginId),
    targetCommandKeyId: uuid(input.targetCommandKeyId),
    importJobId: uuid(input.importJobId),
    requestedAt: timestamp(input.requestedAt),
  };
}

function readRecord(
  record: TombstoneRecord,
  pinned: MappedIntentPins,
):
  | { readonly outcome: "skip" }
  | { readonly outcome: "erase" }
  | {
      readonly outcome: "map";
      readonly subject: ReadySubject;
      readonly sourceIntentId: string;
      readonly sourceRequestedAt: string;
      readonly sourceReceipt: TombstoneReceipt;
    } {
  if (!isRecord(record) || !exactKeys(record, RECORD_KEYS))
    fail(MappedIntentCodes.invalid);
  const intent = record.intent;
  const receipt = record.receipt;
  if (!isRecord(intent) || !exactKeys(intent, INTENT_KEYS))
    fail(MappedIntentCodes.invalid);
  if (!isRecord(receipt) || !exactKeys(receipt, RECEIPT_KEYS))
    fail(MappedIntentCodes.invalid);
  if (intent.version !== 1) fail(MappedIntentCodes.invalid);
  const sourceIntentId = uuid(intent.id);
  const originId = uuid(intent.origin_id);
  const workspaceId = uuid(intent.workspace_id);
  const sourceRequestedAt = timestamp(intent.requested_at);
  uuid(intent.command_key_id);
  hashes(intent.deleted_command_hashes);
  const ledgerId = uuid(receipt.ledger_id);
  const sourceReceipt: TombstoneReceipt = {
    ledger_id: ledgerId,
    cursor: cursor(receipt.cursor),
    digest:
      typeof receipt.digest === "string" && DIGEST_RE.test(receipt.digest)
        ? receipt.digest
        : fail(MappedIntentCodes.invalid),
  };
  if (originId !== pinned.sourceOriginId) fail(MappedIntentCodes.origin);
  if (ledgerId !== pinned.sourceLedgerId) fail(MappedIntentCodes.ledger);
  if (workspaceId !== pinned.sourceWorkspaceId) return { outcome: "skip" };
  const subject = intent.subject;
  if (!isRecord(subject) || typeof subject.kind !== "string")
    fail(MappedIntentCodes.invalid);
  if (subject.kind === "workspace") {
    if (!exactKeys(subject, ["kind"])) fail(MappedIntentCodes.invalid);
    return { outcome: "erase" };
  }
  if (subject.kind === "visitor") {
    if (!exactKeys(subject, ["kind", "visitor_id"]))
      fail(MappedIntentCodes.invalid);
    return {
      outcome: "map",
      subject: { entity: "visitors", sourceId: uuid(subject.visitor_id) },
      sourceIntentId,
      sourceRequestedAt,
      sourceReceipt,
    };
  }
  if (subject.kind === "range") {
    if (
      !exactKeys(subject, ["kind", "conversation_id", "cutoff", "through_seq"])
    )
      fail(MappedIntentCodes.invalid);
    return {
      outcome: "map",
      subject: {
        entity: "conversations",
        sourceId: uuid(subject.conversation_id),
        cutoff: timestamp(subject.cutoff),
        throughSeq: throughSeq(subject.through_seq),
      },
      sourceIntentId,
      sourceRequestedAt,
      sourceReceipt,
    };
  }
  fail(MappedIntentCodes.invalid);
}

function mappedId(result: unknown): string | null {
  if (!isRecord(result) || typeof result.kind !== "string")
    fail(MappedIntentCodes.lookup);
  if (result.kind === "outside_archive") {
    if (!exactKeys(result, ["kind"])) fail(MappedIntentCodes.lookup);
    return null;
  }
  if (result.kind !== "mapped" || !exactKeys(result, ["kind", "id"]))
    fail(MappedIntentCodes.lookup);
  if (typeof result.id !== "string" || !UUID_RE.test(result.id))
    fail(MappedIntentCodes.lookup);
  return result.id;
}

/**
 * Map one already verified source tombstone into a target intent.
 * Pins come from the injected retirement binding. This function does not
 * read the clock, draw randomness, or decide that a source is stopped.
 */
export async function mapRetiredTombstone(
  pins: MappedIntentPins,
  record: TombstoneRecord,
  lookup: IdLookup,
  options?: { readonly signal?: AbortSignal },
): Promise<MappedIntentResult> {
  const pinned = pinsOf(pins);
  const ready = readRecord(record, pinned);
  if (ready.outcome === "skip")
    return { kind: "skipped", reason: "other_workspace" };
  if (ready.outcome === "erase") fail(MappedIntentCodes.erased);
  options?.signal?.throwIfAborted();
  const resolved = await lookup.resolve(
    ready.subject.entity,
    ready.subject.sourceId,
  );
  options?.signal?.throwIfAborted();
  const targetId = mappedId(resolved);
  if (targetId === null) return { kind: "skipped", reason: "outside_archive" };
  const subject: TombstoneIntent["subject"] =
    ready.subject.entity === "visitors"
      ? { kind: "visitor", visitor_id: targetId }
      : {
          kind: "range",
          conversation_id: targetId,
          cutoff: ready.subject.cutoff,
          through_seq: ready.subject.throughSeq,
        };
  return {
    kind: "intent",
    intent: {
      version: 1,
      id: mappedIntentId(
        pinned.importJobId,
        ready.sourceIntentId,
        pinned.targetWorkspaceId,
      ),
      origin_id: pinned.targetOriginId,
      workspace_id: pinned.targetWorkspaceId,
      requested_at: pinned.requestedAt,
      subject,
      command_key_id: pinned.targetCommandKeyId,
      deleted_command_hashes: [],
    },
    association: {
      importJobId: pinned.importJobId,
      sourceIntentId: ready.sourceIntentId,
      sourceRequestedAt: ready.sourceRequestedAt,
      sourceReceipt: ready.sourceReceipt,
    },
  };
}
