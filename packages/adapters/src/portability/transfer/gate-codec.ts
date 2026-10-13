import type { TransferGateIntent } from "../../../../domain/src/ports/transfer-gates.js";

const CLOSED_KEYS: readonly string[] = [
  "action",
  "archive_hash",
  "archive_object_id",
  "confirmation",
  "export_job_id",
  "gate_id",
  "id",
  "origin_id",
  "requested_at",
  "target_workspace_id",
  "version",
  "workspace_id",
];

const MAX_UTF8_BYTES = 16384;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const HASH_RE = /^[0-9a-f]{64}$/;

const STAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3}|\d{6})Z$/;

const MONTH_DAYS = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function invalid(reason: string): never {
  throw new Error(`transfer-gate: invalid: ${reason}`);
}

function isProlepticGregorianLeap(year: number): boolean {
  if (year % 400 === 0) return true;
  if (year % 100 === 0) return false;
  return year % 4 === 0;
}

function isExactUtcStamp(value: string): boolean {
  const match = STAMP_RE.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (!Number.isInteger(year) || year < 0 || year > 9999) return false;
  if (month < 1 || month > 12) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  let days = MONTH_DAYS[month];
  if (month === 2 && isProlepticGregorianLeap(year)) days = 29;
  return days !== undefined && day >= 1 && day <= days;
}

function readClosed(input: object): Record<string, unknown> {
  if (Object.getOwnPropertySymbols(input).length !== 0) invalid("shape");
  const names = Object.getOwnPropertyNames(input);
  const keys =
    Object.getOwnPropertyDescriptor(input, "action")?.value === "finalize"
      ? [...CLOSED_KEYS, "replay_through"]
      : CLOSED_KEYS;
  if (names.length !== keys.length) invalid("shape");
  const present = new Set(names);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (!present.has(key)) invalid("shape");
    const desc = Object.getOwnPropertyDescriptor(input, key);
    if (
      desc === undefined ||
      desc.enumerable !== true ||
      !Object.hasOwn(desc, "value")
    ) {
      invalid("shape");
    }
    out[key] = desc.value;
  }
  return out;
}

function requireUuid(value: unknown, reason: string): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) invalid(reason);
  return value;
}

function requireNull(value: unknown, reason: string): null {
  if (value !== null) invalid(reason);
  return null;
}

function requireNullOrUuid(value: unknown, reason: string): string | null {
  if (value === null) return null;
  return requireUuid(value, reason);
}

function requireHash(value: unknown): string {
  if (typeof value !== "string" || !HASH_RE.test(value))
    invalid("archive_hash");
  return value;
}

function requireConfirmation(
  value: unknown,
): "local_verified" | "owner_attested_remote" {
  if (value !== "local_verified" && value !== "owner_attested_remote") {
    invalid("confirmation");
  }
  return value;
}

export function canonicalGateIntent(input: TransferGateIntent): string {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    invalid("shape");
  }
  const raw = readClosed(input);

  if (typeof raw.version !== "number" || raw.version !== 1) invalid("version");

  const id = requireUuid(raw.id, "id");
  const originId = requireUuid(raw.origin_id, "origin_id");
  const workspaceId = requireUuid(raw.workspace_id, "workspace_id");
  const targetWorkspaceId = requireUuid(
    raw.target_workspace_id,
    "target_workspace_id",
  );
  if (workspaceId === targetWorkspaceId) invalid("workspaces");
  const gateId = requireUuid(raw.gate_id, "gate_id");

  if (
    typeof raw.requested_at !== "string" ||
    !isExactUtcStamp(raw.requested_at)
  ) {
    invalid("requested_at");
  }
  const requestedAt = raw.requested_at;

  const action = raw.action;
  if (
    action !== "prepare" &&
    action !== "bind" &&
    action !== "finalize" &&
    action !== "cancel"
  ) {
    invalid("action");
  }

  let exportJobId: string | null;
  let archiveObjectId: string | null;
  let archiveHash: string | null;
  let confirmation: "local_verified" | "owner_attested_remote" | null;

  if (action === "prepare") {
    exportJobId = requireNull(raw.export_job_id, "export_job_id");
    archiveObjectId = requireNull(raw.archive_object_id, "archive_object_id");
    archiveHash = requireNull(raw.archive_hash, "archive_hash");
    confirmation = requireNull(raw.confirmation, "confirmation");
  } else if (action === "bind") {
    exportJobId = requireUuid(raw.export_job_id, "export_job_id");
    archiveObjectId = requireNull(raw.archive_object_id, "archive_object_id");
    archiveHash = requireNull(raw.archive_hash, "archive_hash");
    confirmation = requireNull(raw.confirmation, "confirmation");
  } else if (action === "cancel") {
    exportJobId = requireNullOrUuid(raw.export_job_id, "export_job_id");
    archiveObjectId = requireNull(raw.archive_object_id, "archive_object_id");
    archiveHash = requireNull(raw.archive_hash, "archive_hash");
    confirmation = requireNull(raw.confirmation, "confirmation");
  } else {
    exportJobId = requireUuid(raw.export_job_id, "export_job_id");
    archiveObjectId = requireUuid(raw.archive_object_id, "archive_object_id");
    archiveHash = requireHash(raw.archive_hash);
    confirmation = requireConfirmation(raw.confirmation);
  }

  const unsorted: Record<string, unknown> = {
    version: 1,
    id,
    origin_id: originId,
    workspace_id: workspaceId,
    target_workspace_id: targetWorkspaceId,
    gate_id: gateId,
    requested_at: requestedAt,
    action,
    export_job_id: exportJobId,
    archive_object_id: archiveObjectId,
    archive_hash: archiveHash,
    confirmation,
  };
  if (action === "finalize") {
    const head = raw.replay_through;
    if (
      !head ||
      typeof head !== "object" ||
      Array.isArray(head) ||
      Object.getOwnPropertyNames(head).sort().join(",") !== "cursor,digest" ||
      Object.getOwnPropertySymbols(head).length
    )
      invalid("replay_through");
    const cursor = Object.getOwnPropertyDescriptor(head, "cursor")?.value;
    const digest = Object.getOwnPropertyDescriptor(head, "digest")?.value;
    if (
      typeof cursor !== "string" ||
      !/^(0|[1-9][0-9]{0,19})$/.test(cursor) ||
      BigInt(cursor) > 18446744073709551615n ||
      typeof digest !== "string" ||
      !HASH_RE.test(digest)
    )
      invalid("replay_through");
    unsorted.replay_through = { cursor, digest };
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(unsorted).sort()) {
    sorted[key] = unsorted[key];
  }
  const encoded = JSON.stringify(sorted);
  if (new TextEncoder().encode(encoded).length > MAX_UTF8_BYTES)
    invalid("size");
  return encoded;
}
