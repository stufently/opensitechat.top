/**
 * Pure projection for the seven knowledge and service-metric export entities.
 * Calls projectKnowledgeMetricsRow. Does not open SQL, files, or network.
 * A projected row is not an insert and does not change schedule triggers.
 */

import {
  KNOWLEDGE_METRICS_ENTITY_NAMES,
  KnowledgeMetricsRowError,
  projectKnowledgeMetricsRow,
  type KnowledgeMetricsEntityName,
  type KnowledgeMetricsExportContext,
  type KnowledgeMetricsRowMap,
} from "./entities/knowledge-metrics.js";

export const KNOWLEDGE_EXPORT_ENTITIES = KNOWLEDGE_METRICS_ENTITY_NAMES;

/** portability_rows.source_id ceiling. Composite keys stay well under this. */
export const KNOWLEDGE_SOURCE_ID_MAX = 512;

const PG_INT_MAX = 2147483647;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CANONICAL_PAIR_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/[0-9]{10}$/;

const UUID_ENTITIES = new Set<KnowledgeMetricsEntityName>([
  "knowledge_sources",
  "knowledge_source_versions",
  "knowledge_chunks",
  "service_cycles",
]);

const PAIR_ENTITIES = new Set<KnowledgeMetricsEntityName>([
  "business_schedules",
  "csat_ratings",
  "ai_confirmed_resolutions",
]);

export class KnowledgeExportError extends Error {
  readonly code: string;
  constructor(code: string, options?: { cause?: unknown }) {
    super(code, options);
    this.name = "KnowledgeExportError";
    this.code = code;
  }
}

/** One reader row. createdAt is null for knowledge_chunks, which have no timestamp column. */
export interface KnowledgeExportSource {
  readonly sourceId: string;
  readonly sourceScope: string;
  readonly createdAt: string | null;
  readonly payload: Record<string, unknown>;
}

export interface KnowledgeCursorPair {
  readonly head: string;
  readonly ord: number;
}

function fail(code: string, cause?: unknown): never {
  throw new KnowledgeExportError(
    code,
    cause === undefined ? undefined : { cause },
  );
}

export function isKnowledgeExportEntity(
  value: string,
): value is KnowledgeMetricsEntityName {
  return (KNOWLEDGE_EXPORT_ENTITIES as readonly string[]).includes(value);
}

function padOrd(ord: number): string {
  return String(ord).padStart(10, "0");
}

/** Positive PostgreSQL int in the closed canonical 10-digit form. */
export function canonicalPositiveOrd(text: string): number {
  if (!/^[0-9]{10}$/.test(text)) fail("knowledge_cursor");
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > PG_INT_MAX)
    fail("knowledge_cursor");
  if (padOrd(value) !== text) fail("knowledge_cursor");
  return value;
}

/**
 * Null cursor starts a page. UUID entities take a lowercase uuid.
 * business_schedules takes site uuid + '/' + 10-digit version.
 * csat_ratings and ai_confirmed_resolutions take conversation uuid + '/' + 10-digit resolution_no.
 */
export function parseKnowledgeExportCursor(
  entity: string,
  cursor: string | null,
): string | KnowledgeCursorPair | null {
  if (!isKnowledgeExportEntity(entity)) fail("knowledge_entity");
  if (cursor === null) return null;
  if (
    typeof cursor !== "string" ||
    cursor.length < 1 ||
    cursor.length > KNOWLEDGE_SOURCE_ID_MAX
  ) {
    fail("knowledge_cursor");
  }
  if (UUID_ENTITIES.has(entity)) {
    if (!UUID_RE.test(cursor)) fail("knowledge_cursor");
    return cursor;
  }
  if (!PAIR_ENTITIES.has(entity)) fail("knowledge_entity");
  if (!CANONICAL_PAIR_RE.test(cursor)) fail("knowledge_cursor");
  const head = cursor.slice(0, 36);
  const ord = canonicalPositiveOrd(cursor.slice(37));
  return { head, ord };
}

export function knowledgeTechnicalKey<E extends KnowledgeMetricsEntityName>(
  entity: E,
  row: KnowledgeMetricsRowMap[E],
): string {
  if (entity === "business_schedules") {
    const schedule = row as KnowledgeMetricsRowMap["business_schedules"];
    return `${schedule.site_id}/${padOrd(schedule.version)}`;
  }
  if (entity === "csat_ratings") {
    const rating = row as KnowledgeMetricsRowMap["csat_ratings"];
    return `${rating.conversation_id}/${padOrd(rating.resolution_no)}`;
  }
  if (entity === "ai_confirmed_resolutions") {
    const confirmed = row as KnowledgeMetricsRowMap["ai_confirmed_resolutions"];
    return `${confirmed.conversation_id}/${padOrd(confirmed.resolution_no)}`;
  }
  return (row as { id: string }).id;
}

function headerTimestamp<E extends KnowledgeMetricsEntityName>(
  entity: E,
  row: KnowledgeMetricsRowMap[E],
): string | null {
  if (entity === "knowledge_chunks") return null;
  if (entity === "service_cycles") {
    return (row as KnowledgeMetricsRowMap["service_cycles"]).opened_at;
  }
  if (entity === "ai_confirmed_resolutions") {
    return (row as KnowledgeMetricsRowMap["ai_confirmed_resolutions"])
      .confirmed_at;
  }
  return (row as { created_at: string }).created_at;
}

/**
 * Projects one reader payload with the knowledge helper.
 * Composite entities keep no invented id. sourceScope is the row site.
 * Hidden auth keys on the raw payload are omitted by the helper.
 */
export function projectKnowledgeExport<E extends KnowledgeMetricsEntityName>(
  entity: E,
  source: KnowledgeExportSource,
  scope: KnowledgeMetricsExportContext,
): KnowledgeMetricsRowMap[E] {
  if (!isKnowledgeExportEntity(entity)) fail("knowledge_entity");
  if (
    source.sourceId.length < 1 ||
    source.sourceId.length > KNOWLEDGE_SOURCE_ID_MAX
  ) {
    fail("knowledge_row");
  }
  let projected: KnowledgeMetricsRowMap[E];
  try {
    projected = projectKnowledgeMetricsRow(entity, source.payload, scope);
  } catch (error) {
    if (error instanceof KnowledgeMetricsRowError) {
      if (error.code === "knowledge_scope") fail("knowledge_scope", error);
      fail("knowledge_row", error);
    }
    throw error;
  }
  const key = knowledgeTechnicalKey(entity, projected);
  if (key !== source.sourceId) fail("knowledge_row");
  if (source.sourceScope !== projected.site_id) fail("knowledge_scope");
  if (headerTimestamp(entity, projected) !== source.createdAt)
    fail("knowledge_header");
  if (entity === "knowledge_chunks" && Object.hasOwn(projected, "created_at")) {
    fail("knowledge_header");
  }
  if (PAIR_ENTITIES.has(entity) && Object.hasOwn(projected, "id"))
    fail("knowledge_row");
  const hidden = [
    "user_id",
    "membership_id",
    "run_id",
    "comment",
    "search",
    "embedding",
  ];
  for (const name of hidden) {
    if (Object.hasOwn(projected, name)) fail("knowledge_row");
  }
  return projected;
}
