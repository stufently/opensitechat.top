/**
 * History export page projection. Calls projectHistoryRow. Does not write SQL,
 * stage rows, or treat a parsed row as auth, membership, or permission.
 * A later coordinator integrates this with the typed registry. This module
 * does not invent a generic row writer.
 */

import {
  HISTORY_ENTITY_NAMES,
  historyOmitManifest,
  historyOmitReason,
  historyOmitWarning,
  projectHistoryRow,
  type ActiveMemberIntent,
  type HistoryEntityName,
  type HistoryExportContext,
  type HistoryOmitReason,
  type HistoryRowMap,
} from "./entities/history.js";
import type { DroppedMetadata } from "./protocol/archive-types.js";

/** Same bound as portability_export_history_page. Callers cannot raise it. */
export const HISTORY_EXPORT_PAGE_SIZE = 200;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const COMPOSITE_CURSOR_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const DATED_ENTITIES = new Set<HistoryEntityName>([
  "conversation_events",
  "invitation_intents",
  "canned_replies",
  "audit_events",
]);

export class ExportHistoryError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "ExportHistoryError";
    this.code = code;
  }
}

/**
 * One reader row. payload is the closed helper input, not a trusted archive line.
 * actorName is historical_actors.display_name. invitationContext is the active
 * membership adapter input (email, role, display_name). Both stay null for every
 * other entity. createdAt is null for tags and conversation_tags. sequence is
 * the event seq, otherwise null. There is no synthetic composite id.
 */
export interface HistoryExportSourceRow {
  readonly sourceId: string;
  readonly sourceScope: string;
  readonly createdAt: string | null;
  readonly sequence: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly actorName: string | null;
  readonly invitationContext: ActiveMemberIntent | null;
  readonly hasMore: boolean;
}

export interface HistoryExportOmission {
  readonly reason: HistoryOmitReason;
  readonly warning: string;
  readonly manifest: DroppedMetadata | null;
}

export type HistoryExportProjection<E extends HistoryEntityName> =
  | {
      readonly kind: "row";
      readonly entity: E;
      readonly sourceId: string;
      readonly sourceScope: string;
      readonly createdAt: string | null;
      readonly sequence: string | null;
      readonly payload: HistoryRowMap[E];
    }
  | {
      readonly kind: "omission";
      readonly entity: E;
      readonly sourceId: string;
      readonly sourceScope: string;
      readonly omission: HistoryExportOmission;
    };

function fail(code: string): never {
  throw new ExportHistoryError(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Lowercase UUID cursor, or conversation_id/tag_id for conversation_tags. Null starts a page. */
export function assertHistoryCursor(
  entity: HistoryEntityName,
  cursor: string | null,
): void {
  if (!HISTORY_ENTITY_NAMES.includes(entity)) fail("history_entity");
  if (cursor === null) return;
  if (typeof cursor !== "string") fail("history_cursor");
  if (entity === "conversation_tags") {
    if (!COMPOSITE_CURSOR_RE.test(cursor)) fail("history_cursor");
    return;
  }
  if (!UUID_RE.test(cursor)) fail("history_cursor");
}

function headerTime(value: unknown, dated: boolean): string | null {
  if (value instanceof Date) fail("history_timestamp");
  if (!dated) {
    if (value !== null) fail("history_header");
    return null;
  }
  if (typeof value !== "string") fail("history_timestamp");
  return value;
}

function headerSequence(
  entity: HistoryEntityName,
  value: unknown,
): string | null {
  if (
    typeof value === "number" ||
    typeof value === "bigint" ||
    value instanceof Date
  ) {
    fail("history_decimal");
  }
  if (entity === "conversation_events") {
    if (typeof value !== "string") fail("history_decimal");
    return value;
  }
  if (value !== null) fail("history_header");
  return null;
}

function actorPayload(source: HistoryExportSourceRow): Record<string, unknown> {
  if (typeof source.actorName !== "string") fail("history_header");
  if (source.invitationContext !== null) fail("history_header");
  if (!isRecord(source.payload)) fail("history_type");
  if (Object.hasOwn(source.payload, "email")) fail("history_refused");
  if (Object.hasOwn(source.payload, "user_id")) fail("history_refused");
  if (Object.hasOwn(source.payload, "role")) fail("history_refused");
  return { ...source.payload, display_name: source.actorName };
}

function inviteContext(source: HistoryExportSourceRow): HistoryExportContext {
  const intent = source.invitationContext;
  if (intent === null) return { workspaceId: "", selectedSiteIds: [] };
  if (source.actorName !== null) fail("history_header");
  if (!isRecord(intent)) fail("history_type");
  return {
    workspaceId: "",
    selectedSiteIds: [],
    activeMemberIntent: {
      email: intent.email,
      role: intent.role,
      display_name: intent.display_name,
    },
  };
}

function helperRaw(
  entity: HistoryEntityName,
  source: HistoryExportSourceRow,
): {
  readonly raw: Record<string, unknown>;
  readonly extra: HistoryExportContext;
} {
  if (!isRecord(source.payload)) fail("history_type");
  if (entity === "historical_actors") {
    return {
      raw: actorPayload(source),
      extra: { workspaceId: "", selectedSiteIds: [] },
    };
  }
  if (entity === "invitation_intents") {
    if (source.actorName !== null && source.invitationContext === null)
      fail("history_header");
    return { raw: { ...source.payload }, extra: inviteContext(source) };
  }
  if (source.actorName !== null || source.invitationContext !== null)
    fail("history_header");
  return {
    raw: { ...source.payload },
    extra: { workspaceId: "", selectedSiteIds: [] },
  };
}

function expectedScope(
  entity: HistoryEntityName,
  raw: Record<string, unknown>,
  workspaceId: string,
): string {
  if (entity === "conversation_events" || entity === "conversation_tags") {
    const site = raw.site_id;
    if (typeof site !== "string") fail("history_scope");
    return site;
  }
  if (entity === "canned_replies") {
    if (raw.site_id === null) return workspaceId;
    if (typeof raw.site_id !== "string") fail("history_scope");
    return raw.site_id;
  }
  return workspaceId;
}

function technicalSourceId(
  entity: HistoryEntityName,
  projected: Record<string, unknown>,
): string {
  if (entity === "conversation_tags") {
    const conversation = projected.conversation_id;
    const tag = projected.tag_id;
    if (typeof conversation !== "string" || typeof tag !== "string")
      fail("history_uuid");
    if (Object.hasOwn(projected, "id")) fail("history_unknown_field");
    return `${conversation}/${tag}`;
  }
  const id = projected.id;
  if (typeof id !== "string") fail("history_uuid");
  return id;
}

/**
 * Project one reader row through projectHistoryRow.
 * Null from the helper becomes an omission with historyOmitWarning. It is not a kept row.
 */
export function projectHistoryExportSource<E extends HistoryEntityName>(
  entity: E,
  source: HistoryExportSourceRow,
  scope: HistoryExportContext,
): HistoryExportProjection<E> {
  if (!HISTORY_ENTITY_NAMES.includes(entity)) fail("history_entity");
  if (
    typeof source.sourceId !== "string" ||
    source.sourceId.length < 1 ||
    source.sourceId.length > 512
  ) {
    fail("history_header");
  }
  if (typeof source.sourceScope !== "string") fail("history_scope");
  const dated = DATED_ENTITIES.has(entity);
  const createdAt = headerTime(source.createdAt, dated);
  const sequence = headerSequence(entity, source.sequence);
  const { raw, extra } = helperRaw(entity, source);
  const context: HistoryExportContext = {
    workspaceId: scope.workspaceId,
    selectedSiteIds: scope.selectedSiteIds,
    ...(extra.activeMemberIntent !== undefined
      ? { activeMemberIntent: extra.activeMemberIntent }
      : {}),
  };
  if (source.sourceScope !== expectedScope(entity, raw, scope.workspaceId))
    fail("history_scope");

  const projected = projectHistoryRow(entity, raw, context);
  if (projected === null) {
    const reason = historyOmitReason(entity, raw, context);
    if (reason === null) fail("history_header");
    return {
      kind: "omission",
      entity,
      sourceId: source.sourceId,
      sourceScope: source.sourceScope,
      omission: {
        reason,
        warning: historyOmitWarning(reason),
        manifest: historyOmitManifest(reason),
      },
    };
  }
  const row = projected as unknown as Record<string, unknown>;
  if (source.sourceId !== technicalSourceId(entity, row))
    fail("history_header");
  if (dated) {
    const rowCreated = row.created_at;
    if (typeof rowCreated !== "string" || rowCreated !== createdAt)
      fail("history_header");
  }
  if (entity === "conversation_events" && row.seq !== sequence)
    fail("history_header");
  return {
    kind: "row",
    entity,
    sourceId: source.sourceId,
    sourceScope: source.sourceScope,
    createdAt,
    sequence,
    payload: projected,
  };
}
