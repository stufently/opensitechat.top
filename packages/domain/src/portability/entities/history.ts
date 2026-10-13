/**
 * Portable projections for seven history entities.
 * Parsing checks shape and source scope only. A successful parse is not a
 * trust, permission, membership, or auth proof.
 *
 * projectHistoryRow returns null only for invitation_intents and audit_events,
 * and only for the omissions documented in HISTORY-COVERAGE.md. Business
 * conversation events are never omitted: an unknown type or an unsupported
 * payload throws history_refused.
 */

import type { DroppedMetadata } from "../protocol/archive-types.js";
import type { CoreSourceScope } from "./core.js";

export const HISTORY_ENTITY_NAMES = [
  "conversation_events",
  "historical_actors",
  "invitation_intents",
  "tags",
  "conversation_tags",
  "canned_replies",
  "audit_events",
] as const;

export type HistoryEntityName = (typeof HISTORY_ENTITY_NAMES)[number];

export const HistoryRowCodes = {
  history_entity: "history_entity",
  history_type: "history_type",
  history_unknown_field: "history_unknown_field",
  history_scope: "history_scope",
  history_enum: "history_enum",
  history_bound: "history_bound",
  history_timestamp: "history_timestamp",
  history_uuid: "history_uuid",
  history_decimal: "history_decimal",
  history_refused: "history_refused",
} as const;

export type HistoryRowCode =
  (typeof HistoryRowCodes)[keyof typeof HistoryRowCodes];

export class HistoryRowError extends Error {
  readonly code: HistoryRowCode;
  constructor(code: HistoryRowCode) {
    super(code);
    this.name = "HistoryRowError";
    this.code = code;
  }
}

/**
 * Explicit adapter context. activeMemberIntent is set only when the adapter
 * has already resolved one active membership through the workspace source
 * (membership id + user.name + user.email). The raw membership row is not a
 * source of email, role, user id, or auth.
 */
export interface ActiveMemberIntent {
  readonly email: string;
  readonly role: "owner" | "admin" | "agent";
  readonly display_name: string | null;
}

export interface HistoryExportContext extends CoreSourceScope {
  readonly activeMemberIntent?: ActiveMemberIntent;
}

export type ConversationEventType =
  | "message.created"
  | "note.created"
  | "conversation.assigned"
  | "conversation.handoff"
  | "conversation.status_changed"
  | "history.truncated"
  | "sla.breached"
  | "sla.escalated";

export interface MessageEventPayload {
  readonly message_id: string;
}

export interface AssignedEventPayload {
  readonly assigned: boolean;
  readonly assignee_membership_id: string | null;
  /** Null when the auto-assignment emitter omitted the key. */
  readonly originating_membership_id: string | null;
}

/** Caller code preserved exactly. Not freeform text. */
export interface HandoffEventPayload {
  readonly reason: string;
}

export interface SlaEventPayload {
  readonly cycle_id: string;
  readonly cycle_no: number;
  readonly due_at: string;
}

export interface StatusEventPayload {
  readonly status: "open" | "pending" | "resolved" | "spam";
  readonly resolution_no: number;
}

export interface TruncatedEventPayload {
  readonly retention_floor: string;
  readonly public_retention_floor: string;
  readonly visibility_epoch: number;
}

export type ConversationEventPayload =
  | MessageEventPayload
  | AssignedEventPayload
  | HandoffEventPayload
  | StatusEventPayload
  | TruncatedEventPayload
  | SlaEventPayload;

export interface ConversationEventRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly site_id: string;
  readonly conversation_id: string;
  readonly seq: string;
  readonly public_seq: string | null;
  readonly type: ConversationEventType;
  readonly payload: ConversationEventPayload;
  readonly created_at: string;
}

/** Source membership id plus display name. Not an auth membership. */
export interface HistoricalActorRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly display_name: string;
}

export interface InvitationIntentRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly email: string;
  readonly role: "admin" | "agent";
  readonly display_name: string | null;
  readonly created_at: string;
}

export interface TagRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly name: string;
  readonly color: string;
}

export interface ConversationTagRow {
  readonly workspace_id: string;
  readonly conversation_id: string;
  readonly tag_id: string;
}

export interface CannedReplyRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly site_id: string | null;
  readonly title: string;
  readonly shortcut: string;
  readonly body: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export const AUDIT_ACTIONS = [
  "membership.changed",
  "membership.removed",
  "invitation.created",
  "site.created",
  "site.updated",
  "site.engagement_updated",
  "schedule.updated",
  "knowledge.staged",
  "knowledge.published",
  "knowledge.unpublished",
  "knowledge.removed",
  "knowledge.saved",
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface AuditActorRef {
  readonly kind: "membership";
  readonly id: string;
}

export interface AuditEventRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly actor: AuditActorRef;
  readonly action: AuditAction;
  readonly resource_id: string | null;
  readonly metadata: Record<string, never>;
  readonly created_at: string;
}

export interface HistoryRowMap {
  conversation_events: ConversationEventRow;
  historical_actors: HistoricalActorRow;
  invitation_intents: InvitationIntentRow;
  tags: TagRow;
  conversation_tags: ConversationTagRow;
  canned_replies: CannedReplyRow;
  audit_events: AuditEventRow;
}

export type HistoryOmitReason =
  | "accepted_invitation"
  | "inactive_member"
  | "technical_audit"
  | "unsafe_audit";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DECIMAL_RE = /^(0|[1-9][0-9]{0,18})$/;
const TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.(\d{1,6}))?Z$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const PG_INT_MAX = 2147483647;
const PG_BIGINT_MAX = 9223372036854775807n;
/** user.name and invitations.email are unbounded text. Archive ceiling only. */
const UNBOUNDED_TEXT = 100_000;
const EVENT_TYPES = [
  "message.created",
  "note.created",
  "conversation.assigned",
  "conversation.handoff",
  "conversation.status_changed",
  "history.truncated",
  "sla.breached",
  "sla.escalated",
] as const;
/** ConversationsService.handoff allows 1..200 characters. Only uppercase codes are archived. */
const HANDOFF_REASON_RE = /^[A-Z][A-Z0-9_]{0,199}$/;
const PRIVATE_EVENT_TYPES = new Set<ConversationEventType>([
  "note.created",
  "sla.breached",
  "sla.escalated",
]);
const STATUSES = ["open", "pending", "resolved", "spam"] as const;
const TECHNICAL_AUDIT_ACTIONS = new Set(["ai.usage.anonymous_resolved"]);
const AUDIT_ACTION_SET = new Set<string>(AUDIT_ACTIONS);

const EVENT_KEYS = [
  "id",
  "workspace_id",
  "site_id",
  "conversation_id",
  "seq",
  "public_seq",
  "type",
  "payload",
  "created_at",
] as const;
const ACTOR_KEYS = ["id", "workspace_id", "display_name"] as const;
const INVITE_KEYS = [
  "id",
  "workspace_id",
  "email",
  "role",
  "display_name",
  "created_at",
] as const;
const TAG_KEYS = ["id", "workspace_id", "name", "color"] as const;
const CONVERSATION_TAG_KEYS = [
  "workspace_id",
  "conversation_id",
  "tag_id",
] as const;
const CANNED_KEYS = [
  "id",
  "workspace_id",
  "site_id",
  "title",
  "shortcut",
  "body",
  "created_at",
  "updated_at",
] as const;
const AUDIT_KEYS = [
  "id",
  "workspace_id",
  "actor",
  "action",
  "resource_id",
  "metadata",
  "created_at",
] as const;

function fail(code: HistoryRowCode): never {
  throw new HistoryRowError(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function codePoints(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

function uuid(value: unknown): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) fail("history_uuid");
  return value;
}

function nullableUuid(value: unknown): string | null {
  if (value === null) return null;
  return uuid(value);
}

function timestamp(value: unknown): string {
  if (value instanceof Date) fail("history_timestamp");
  if (typeof value !== "string" || !TS_RE.test(value))
    fail("history_timestamp");
  const match = TS_RE.exec(value);
  if (!match) fail("history_timestamp");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    fail("history_timestamp");
  const asUtc = new Date(0);
  asUtc.setUTCFullYear(year, month - 1, day);
  asUtc.setUTCHours(hour, minute, second, 0);
  if (
    asUtc.getUTCFullYear() !== year ||
    asUtc.getUTCMonth() !== month - 1 ||
    asUtc.getUTCDate() !== day
  )
    fail("history_timestamp");
  return value;
}

function pgInt(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value))
    fail("history_bound");
  if (value < min || value > max) fail("history_bound");
  return value;
}

function exportPgInt(value: unknown, min: number, max: number): number {
  if (typeof value === "string" && /^(0|-?[1-9][0-9]{0,9})$/.test(value)) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) fail("history_bound");
    return pgInt(parsed, min, max);
  }
  return pgInt(value, min, max);
}

function decimal(value: unknown, min: bigint, max: bigint): string {
  if (typeof value !== "string" || !DECIMAL_RE.test(value))
    fail("history_decimal");
  let parsed: bigint;
  try {
    parsed = BigInt(value);
  } catch {
    fail("history_decimal");
  }
  if (parsed < min || parsed > max) fail("history_decimal");
  return value;
}

function exportDecimal(value: unknown, min: bigint, max: bigint): string {
  if (typeof value === "bigint") return decimal(value.toString(), min, max);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) fail("history_decimal");
    return decimal(String(value), min, max);
  }
  return decimal(value, min, max);
}

function textPoints(value: unknown, maxPoints: number, minPoints = 0): string {
  if (typeof value !== "string" || value.includes("\0")) fail("history_bound");
  const points = codePoints(value);
  if (points < minPoints || points > maxPoints) fail("history_bound");
  return value;
}

function enumValue<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !allowed.includes(value as T))
    fail("history_enum");
  return value as T;
}

function exact(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (!isRecord(value)) fail("history_type");
  const present = Object.keys(value);
  if (present.length !== keys.length) {
    const allowed = new Set<string>(keys);
    for (const key of present) {
      if (!allowed.has(key)) fail("history_unknown_field");
    }
    fail("history_type");
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) fail("history_type");
  }
  return value;
}

function dbRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) fail("history_type");
  return value;
}

function read(row: Record<string, unknown>, key: string): unknown {
  if (!Object.hasOwn(row, key)) fail("history_type");
  return row[key];
}

function scopeOf(scope: CoreSourceScope): {
  workspaceId: string;
  sites: Set<string>;
} {
  const workspaceId = uuid(scope.workspaceId);
  if (!Array.isArray(scope.selectedSiteIds)) fail("history_scope");
  const sites = new Set<string>();
  for (const id of scope.selectedSiteIds) {
    const parsed = uuid(id);
    if (sites.has(parsed)) fail("history_scope");
    sites.add(parsed);
  }
  return { workspaceId, sites };
}

function requireWorkspace(rowWorkspace: string, workspaceId: string): void {
  if (rowWorkspace !== workspaceId) fail("history_scope");
}

function requireSite(siteId: string, sites: Set<string>): void {
  if (!sites.has(siteId)) fail("history_scope");
}

function schemaVersionOk(value: unknown): void {
  if (value === undefined || value === 1 || value === "1") return;
  fail("history_refused");
}

function inviteRole(value: unknown): "admin" | "agent" {
  if (value === "owner") return "admin";
  return enumValue(value, ["admin", "agent"] as const);
}

function emptyMetadata(value: unknown): Record<string, never> {
  if (!isRecord(value)) fail("history_type");
  if (Object.keys(value).length !== 0) fail("history_unknown_field");
  return {};
}

type Outcome<T> = { readonly row: T } | { readonly omit: HistoryOmitReason };

function projectPayload(
  type: ConversationEventType,
  payload: unknown,
): ConversationEventPayload {
  const raw = dbRecord(payload);
  if (type === "message.created" || type === "note.created") {
    const message = raw.message;
    if (!isRecord(message)) fail("history_type");
    const messageId = read(message, "id");
    return { message_id: uuid(messageId) };
  }
  if (type === "conversation.assigned") {
    if (!Object.hasOwn(raw, "assignee_membership_id")) fail("history_refused");
    if (!Object.hasOwn(raw, "assigned")) fail("history_type");
    const assignee = nullableUuid(raw.assignee_membership_id);
    const originating = Object.hasOwn(raw, "originating_membership_id")
      ? nullableUuid(raw.originating_membership_id)
      : null;
    if (typeof raw.assigned !== "boolean") fail("history_type");
    if (raw.assigned !== (assignee !== null)) fail("history_bound");
    return {
      assigned: raw.assigned,
      assignee_membership_id: assignee,
      originating_membership_id: originating,
    };
  }
  if (type === "conversation.handoff") {
    const reason = read(raw, "reason");
    if (typeof reason !== "string" || !HANDOFF_REASON_RE.test(reason))
      fail("history_bound");
    return { reason };
  }
  if (type === "sla.breached" || type === "sla.escalated") {
    return {
      cycle_id: uuid(read(raw, "cycle_id")),
      cycle_no: exportPgInt(read(raw, "cycle_no"), 1, PG_INT_MAX),
      due_at: timestamp(read(raw, "due_at")),
    };
  }
  if (type === "conversation.status_changed") {
    return {
      status: enumValue(read(raw, "status"), STATUSES),
      resolution_no: exportPgInt(read(raw, "resolution_no"), 0, PG_INT_MAX),
    };
  }
  return {
    retention_floor: exportDecimal(
      read(raw, "retention_floor"),
      0n,
      PG_BIGINT_MAX,
    ),
    public_retention_floor: exportDecimal(
      read(raw, "public_retention_floor"),
      0n,
      PG_BIGINT_MAX,
    ),
    visibility_epoch: exportPgInt(read(raw, "visibility_epoch"), 0, PG_INT_MAX),
  };
}

function parsePayload(
  type: ConversationEventType,
  payload: unknown,
): ConversationEventPayload {
  if (type === "message.created" || type === "note.created") {
    const row = exact(payload, ["message_id"]);
    return { message_id: uuid(row.message_id) };
  }
  if (type === "conversation.assigned") {
    const row = exact(payload, [
      "assigned",
      "assignee_membership_id",
      "originating_membership_id",
    ]);
    if (typeof row.assigned !== "boolean") fail("history_type");
    const assignee = nullableUuid(row.assignee_membership_id);
    if (row.assigned !== (assignee !== null)) fail("history_bound");
    return {
      assigned: row.assigned,
      assignee_membership_id: assignee,
      originating_membership_id: nullableUuid(row.originating_membership_id),
    };
  }
  if (type === "conversation.handoff") {
    const row = exact(payload, ["reason"]);
    if (typeof row.reason !== "string" || !HANDOFF_REASON_RE.test(row.reason))
      fail("history_bound");
    return { reason: row.reason };
  }
  if (type === "sla.breached" || type === "sla.escalated") {
    const row = exact(payload, ["cycle_id", "cycle_no", "due_at"]);
    return {
      cycle_id: uuid(row.cycle_id),
      cycle_no: pgInt(row.cycle_no, 1, PG_INT_MAX),
      due_at: timestamp(row.due_at),
    };
  }
  if (type === "conversation.status_changed") {
    const row = exact(payload, ["status", "resolution_no"]);
    return {
      status: enumValue(row.status, STATUSES),
      resolution_no: pgInt(row.resolution_no, 0, PG_INT_MAX),
    };
  }
  const row = exact(payload, [
    "retention_floor",
    "public_retention_floor",
    "visibility_epoch",
  ]);
  return {
    retention_floor: decimal(row.retention_floor, 0n, PG_BIGINT_MAX),
    public_retention_floor: decimal(
      row.public_retention_floor,
      0n,
      PG_BIGINT_MAX,
    ),
    visibility_epoch: pgInt(row.visibility_epoch, 0, PG_INT_MAX),
  };
}

function projectEvent(
  raw: Record<string, unknown>,
  scope: HistoryExportContext,
): ConversationEventRow {
  schemaVersionOk(raw.schema_version);
  const typeValue = read(raw, "type");
  if (
    typeof typeValue !== "string" ||
    !EVENT_TYPES.includes(typeValue as ConversationEventType)
  )
    fail("history_refused");
  const type = typeValue as ConversationEventType;
  const workspaceId = uuid(read(raw, "workspace_id"));
  const siteId = uuid(read(raw, "site_id"));
  const bounded = scopeOf(scope);
  requireWorkspace(workspaceId, bounded.workspaceId);
  requireSite(siteId, bounded.sites);
  const publicSeq = read(raw, "public_seq");
  const publicParsed =
    publicSeq === null ? null : exportDecimal(publicSeq, 1n, PG_BIGINT_MAX);
  if (PRIVATE_EVENT_TYPES.has(type)) {
    if (publicParsed !== null) fail("history_bound");
  } else if (publicParsed === null) fail("history_bound");
  return {
    id: uuid(read(raw, "id")),
    workspace_id: workspaceId,
    site_id: siteId,
    conversation_id: uuid(read(raw, "conversation_id")),
    seq: exportDecimal(read(raw, "seq"), 1n, PG_BIGINT_MAX),
    public_seq: publicParsed,
    type,
    payload: projectPayload(type, read(raw, "payload")),
    created_at: timestamp(read(raw, "created_at")),
  };
}

function parseEvent(
  value: unknown,
  scope: CoreSourceScope,
): ConversationEventRow {
  const row = exact(value, EVENT_KEYS);
  const type = enumValue(row.type, EVENT_TYPES);
  const bounded = scopeOf(scope);
  const workspaceId = uuid(row.workspace_id);
  const siteId = uuid(row.site_id);
  requireWorkspace(workspaceId, bounded.workspaceId);
  requireSite(siteId, bounded.sites);
  const publicSeq =
    row.public_seq === null ? null : decimal(row.public_seq, 1n, PG_BIGINT_MAX);
  if (PRIVATE_EVENT_TYPES.has(type)) {
    if (publicSeq !== null) fail("history_bound");
  } else if (publicSeq === null) fail("history_bound");
  return {
    id: uuid(row.id),
    workspace_id: workspaceId,
    site_id: siteId,
    conversation_id: uuid(row.conversation_id),
    seq: decimal(row.seq, 1n, PG_BIGINT_MAX),
    public_seq: publicSeq,
    type,
    payload: parsePayload(type, row.payload),
    created_at: timestamp(row.created_at),
  };
}

function projectActor(
  raw: Record<string, unknown>,
  scope: HistoryExportContext,
): HistoricalActorRow {
  const bounded = scopeOf(scope);
  const workspaceId = uuid(read(raw, "workspace_id"));
  requireWorkspace(workspaceId, bounded.workspaceId);
  return {
    id: uuid(read(raw, "id")),
    workspace_id: workspaceId,
    display_name: textPoints(read(raw, "display_name"), 120, 1),
  };
}

function parseActor(
  value: unknown,
  scope: CoreSourceScope,
): HistoricalActorRow {
  const row = exact(value, ACTOR_KEYS);
  const bounded = scopeOf(scope);
  const workspaceId = uuid(row.workspace_id);
  requireWorkspace(workspaceId, bounded.workspaceId);
  return {
    id: uuid(row.id),
    workspace_id: workspaceId,
    display_name: textPoints(row.display_name, 120, 1),
  };
}

function projectInvite(
  raw: Record<string, unknown>,
  scope: HistoryExportContext,
): Outcome<InvitationIntentRow> {
  const bounded = scopeOf(scope);
  const workspaceId = uuid(read(raw, "workspace_id"));
  requireWorkspace(workspaceId, bounded.workspaceId);
  const id = uuid(read(raw, "id"));
  const createdAt = timestamp(read(raw, "created_at"));
  if (scope.activeMemberIntent !== undefined) {
    if (!Object.hasOwn(raw, "state")) fail("history_type");
    if (raw.state !== "active") return { omit: "inactive_member" };
    const intent = scope.activeMemberIntent;
    if (!isRecord(intent)) fail("history_type");
    return {
      row: {
        id,
        workspace_id: workspaceId,
        email: textPoints(intent.email, UNBOUNDED_TEXT, 1),
        role: inviteRole(intent.role),
        display_name:
          intent.display_name === null
            ? null
            : textPoints(intent.display_name, 120, 1),
        created_at: createdAt,
      },
    };
  }
  if (Object.hasOwn(raw, "user_id")) fail("history_refused");
  if (!Object.hasOwn(raw, "accepted_at")) fail("history_type");
  if (raw.accepted_at !== null) return { omit: "accepted_invitation" };
  return {
    row: {
      id,
      workspace_id: workspaceId,
      email: textPoints(read(raw, "email"), UNBOUNDED_TEXT, 1),
      role: inviteRole(read(raw, "role")),
      display_name:
        raw.portable_display_name === undefined ||
        raw.portable_display_name === null
          ? null
          : textPoints(raw.portable_display_name, 120, 1),
      created_at: createdAt,
    },
  };
}

function parseInvite(
  value: unknown,
  scope: CoreSourceScope,
): InvitationIntentRow {
  const row = exact(value, INVITE_KEYS);
  const bounded = scopeOf(scope);
  const workspaceId = uuid(row.workspace_id);
  requireWorkspace(workspaceId, bounded.workspaceId);
  if (row.role === "owner") fail("history_enum");
  return {
    id: uuid(row.id),
    workspace_id: workspaceId,
    email: textPoints(row.email, UNBOUNDED_TEXT, 1),
    role: enumValue(row.role, ["admin", "agent"] as const),
    display_name:
      row.display_name === null ? null : textPoints(row.display_name, 120, 1),
    created_at: timestamp(row.created_at),
  };
}

function projectTag(
  raw: Record<string, unknown>,
  scope: HistoryExportContext,
): TagRow {
  const bounded = scopeOf(scope);
  const workspaceId = uuid(read(raw, "workspace_id"));
  requireWorkspace(workspaceId, bounded.workspaceId);
  const color = read(raw, "color");
  if (typeof color !== "string" || !COLOR_RE.test(color)) fail("history_bound");
  return {
    id: uuid(read(raw, "id")),
    workspace_id: workspaceId,
    name: textPoints(read(raw, "name"), 80, 1),
    color,
  };
}

function parseTag(value: unknown, scope: CoreSourceScope): TagRow {
  const row = exact(value, TAG_KEYS);
  const bounded = scopeOf(scope);
  const workspaceId = uuid(row.workspace_id);
  requireWorkspace(workspaceId, bounded.workspaceId);
  if (typeof row.color !== "string" || !COLOR_RE.test(row.color))
    fail("history_bound");
  return {
    id: uuid(row.id),
    workspace_id: workspaceId,
    name: textPoints(row.name, 80, 1),
    color: row.color,
  };
}

function projectConversationTag(
  raw: Record<string, unknown>,
  scope: HistoryExportContext,
): ConversationTagRow {
  const bounded = scopeOf(scope);
  const workspaceId = uuid(read(raw, "workspace_id"));
  requireWorkspace(workspaceId, bounded.workspaceId);
  requireSite(uuid(read(raw, "site_id")), bounded.sites);
  return {
    workspace_id: workspaceId,
    conversation_id: uuid(read(raw, "conversation_id")),
    tag_id: uuid(read(raw, "tag_id")),
  };
}

function parseConversationTag(
  value: unknown,
  scope: CoreSourceScope,
): ConversationTagRow {
  const row = exact(value, CONVERSATION_TAG_KEYS);
  const bounded = scopeOf(scope);
  const workspaceId = uuid(row.workspace_id);
  requireWorkspace(workspaceId, bounded.workspaceId);
  return {
    workspace_id: workspaceId,
    conversation_id: uuid(row.conversation_id),
    tag_id: uuid(row.tag_id),
  };
}

function projectCanned(
  raw: Record<string, unknown>,
  scope: HistoryExportContext,
): CannedReplyRow {
  const bounded = scopeOf(scope);
  const workspaceId = uuid(read(raw, "workspace_id"));
  requireWorkspace(workspaceId, bounded.workspaceId);
  const siteRaw = read(raw, "site_id");
  const siteId = siteRaw === null ? null : uuid(siteRaw);
  if (siteId !== null) requireSite(siteId, bounded.sites);
  return {
    id: uuid(read(raw, "id")),
    workspace_id: workspaceId,
    site_id: siteId,
    title: textPoints(read(raw, "title"), 120, 1),
    shortcut: textPoints(read(raw, "shortcut"), 80, 1),
    body: textPoints(read(raw, "body"), 8000, 1),
    created_at: timestamp(read(raw, "created_at")),
    updated_at: timestamp(read(raw, "updated_at")),
  };
}

function parseCanned(value: unknown, scope: CoreSourceScope): CannedReplyRow {
  const row = exact(value, CANNED_KEYS);
  const bounded = scopeOf(scope);
  const workspaceId = uuid(row.workspace_id);
  requireWorkspace(workspaceId, bounded.workspaceId);
  const siteId = row.site_id === null ? null : uuid(row.site_id);
  if (siteId !== null) requireSite(siteId, bounded.sites);
  return {
    id: uuid(row.id),
    workspace_id: workspaceId,
    site_id: siteId,
    title: textPoints(row.title, 120, 1),
    shortcut: textPoints(row.shortcut, 80, 1),
    body: textPoints(row.body, 8000, 1),
    created_at: timestamp(row.created_at),
    updated_at: timestamp(row.updated_at),
  };
}

function auditActor(value: unknown): AuditActorRef | HistoryOmitReason {
  if (typeof value === "string" || value === null || !isRecord(value))
    return "unsafe_audit";
  const keys = Object.keys(value);
  for (const key of keys) {
    if (key !== "membership_id" && key !== "user_id") return "unsafe_audit";
  }
  if (!Object.hasOwn(value, "membership_id")) return "unsafe_audit";
  if (
    typeof value.membership_id !== "string" ||
    !UUID_RE.test(value.membership_id)
  )
    return "unsafe_audit";
  return { kind: "membership", id: value.membership_id };
}

function projectAudit(
  raw: Record<string, unknown>,
  scope: HistoryExportContext,
): Outcome<AuditEventRow> {
  const bounded = scopeOf(scope);
  const workspaceId = uuid(read(raw, "workspace_id"));
  requireWorkspace(workspaceId, bounded.workspaceId);
  const action = read(raw, "action");
  if (typeof action !== "string") fail("history_type");
  if (TECHNICAL_AUDIT_ACTIONS.has(action)) return { omit: "technical_audit" };
  if (!AUDIT_ACTION_SET.has(action)) return { omit: "unsafe_audit" };
  const metadata = raw.safe_metadata === undefined ? {} : raw.safe_metadata;
  if (!isRecord(metadata)) return { omit: "unsafe_audit" };
  if (Object.keys(metadata).length !== 0) return { omit: "unsafe_audit" };
  const actor = auditActor(read(raw, "actor_ref"));
  if (typeof actor === "string") return { omit: actor };
  return {
    row: {
      id: uuid(read(raw, "id")),
      workspace_id: workspaceId,
      actor,
      action: action as AuditAction,
      resource_id: nullableUuid(read(raw, "resource_id")),
      metadata: {},
      created_at: timestamp(read(raw, "created_at")),
    },
  };
}

function parseAudit(value: unknown, scope: CoreSourceScope): AuditEventRow {
  const row = exact(value, AUDIT_KEYS);
  const bounded = scopeOf(scope);
  const workspaceId = uuid(row.workspace_id);
  requireWorkspace(workspaceId, bounded.workspaceId);
  const actor = exact(row.actor, ["kind", "id"]);
  if (actor.kind !== "membership") fail("history_enum");
  return {
    id: uuid(row.id),
    workspace_id: workspaceId,
    actor: { kind: "membership", id: uuid(actor.id) },
    action: enumValue(row.action, AUDIT_ACTIONS),
    resource_id: nullableUuid(row.resource_id),
    metadata: emptyMetadata(row.metadata),
    created_at: timestamp(row.created_at),
  };
}

function outcomeOf<E extends HistoryEntityName>(
  entity: E,
  raw: unknown,
  context: HistoryExportContext,
): Outcome<HistoryRowMap[E]> {
  if (!HISTORY_ENTITY_NAMES.includes(entity)) fail("history_entity");
  const row = dbRecord(raw);
  if (entity === "conversation_events")
    return { row: projectEvent(row, context) as HistoryRowMap[E] };
  if (entity === "historical_actors")
    return { row: projectActor(row, context) as HistoryRowMap[E] };
  if (entity === "invitation_intents")
    return projectInvite(row, context) as Outcome<HistoryRowMap[E]>;
  if (entity === "tags")
    return { row: projectTag(row, context) as HistoryRowMap[E] };
  if (entity === "conversation_tags")
    return { row: projectConversationTag(row, context) as HistoryRowMap[E] };
  if (entity === "canned_replies")
    return { row: projectCanned(row, context) as HistoryRowMap[E] };
  return projectAudit(row, context) as Outcome<HistoryRowMap[E]>;
}

export function projectHistoryRow<E extends HistoryEntityName>(
  entity: E,
  raw: unknown,
  context: HistoryExportContext,
): HistoryRowMap[E] | null {
  const outcome = outcomeOf(entity, raw, context);
  if ("omit" in outcome) return null;
  return outcome.row;
}

/** Why projectHistoryRow returned null. Throws the same errors as projection. */
export function historyOmitReason(
  entity: HistoryEntityName,
  raw: unknown,
  context: HistoryExportContext,
): HistoryOmitReason | null {
  const outcome = outcomeOf(entity, raw, context);
  if ("omit" in outcome) return outcome.omit;
  return null;
}

/**
 * Closed manifest token for an omission. Null means no dropped_metadata token.
 * A null projection is not archive acceptance. ExportService must count
 * historyOmitWarning and put that warning on the job. technical_audit must
 * not be treated as a complete business history.
 */
export function historyOmitManifest(
  reason: HistoryOmitReason,
): DroppedMetadata | null {
  if (reason === "technical_audit") return "technical_accounting";
  return null;
}

/** Stable warning token. ExportService records one count per omitted source row. */
export function historyOmitWarning(reason: HistoryOmitReason): string {
  if (reason === "technical_audit") return "technical_accounting";
  if (reason === "unsafe_audit") return "audit_action_omitted";
  if (reason === "accepted_invitation") return "accepted_invitation_omitted";
  return "inactive_member_omitted";
}

export function parseHistoryRow<E extends HistoryEntityName>(
  entity: E,
  value: unknown,
  scope: CoreSourceScope,
): HistoryRowMap[E] {
  if (!HISTORY_ENTITY_NAMES.includes(entity)) fail("history_entity");
  if (entity === "conversation_events")
    return parseEvent(value, scope) as HistoryRowMap[E];
  if (entity === "historical_actors")
    return parseActor(value, scope) as HistoryRowMap[E];
  if (entity === "invitation_intents")
    return parseInvite(value, scope) as HistoryRowMap[E];
  if (entity === "tags") return parseTag(value, scope) as HistoryRowMap[E];
  if (entity === "conversation_tags")
    return parseConversationTag(value, scope) as HistoryRowMap[E];
  if (entity === "canned_replies")
    return parseCanned(value, scope) as HistoryRowMap[E];
  return parseAudit(value, scope) as HistoryRowMap[E];
}
