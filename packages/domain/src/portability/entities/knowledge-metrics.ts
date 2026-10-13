/**
 * Portable projections for seven knowledge and service-metric entities.
 * Parsing checks shape and source scope only. A successful parse is not a
 * trust, permission, activation, or scheduler proof. This module does not insert.
 *
 * Timestamps are canonical UTC strings with 1 to 6 fraction digits, returned
 * unchanged. A Date is rejected. PostgreSQL bigint values are decimal strings.
 * Lengths use Unicode code points (char_length). Stored text is not normalized.
 *
 * projectKnowledgeMetricsRow copies only the portable keys. Secret and derived
 * keys are omitted. knowledgeMetricsDrops names the derived or credential keys
 * that were present and omitted. Parse rejects those keys.
 */

import { createHash } from "node:crypto";

import type { CoreSourceScope } from "./core.js";

export const KNOWLEDGE_METRICS_ENTITY_NAMES = [
  "knowledge_sources",
  "knowledge_source_versions",
  "knowledge_chunks",
  "business_schedules",
  "service_cycles",
  "csat_ratings",
  "ai_confirmed_resolutions",
] as const;

export type KnowledgeMetricsEntityName =
  (typeof KNOWLEDGE_METRICS_ENTITY_NAMES)[number];

export const KnowledgeMetricsRowCodes = {
  knowledge_entity: "knowledge_entity",
  knowledge_type: "knowledge_type",
  knowledge_unknown_field: "knowledge_unknown_field",
  knowledge_scope: "knowledge_scope",
  knowledge_enum: "knowledge_enum",
  knowledge_bound: "knowledge_bound",
  knowledge_timestamp: "knowledge_timestamp",
  knowledge_uuid: "knowledge_uuid",
  knowledge_decimal: "knowledge_decimal",
  knowledge_hash: "knowledge_hash",
  knowledge_refused: "knowledge_refused",
} as const;

export type KnowledgeMetricsRowCode =
  (typeof KnowledgeMetricsRowCodes)[keyof typeof KnowledgeMetricsRowCodes];

export class KnowledgeMetricsRowError extends Error {
  readonly code: KnowledgeMetricsRowCode;
  constructor(code: KnowledgeMetricsRowCode) {
    super(code);
    this.name = "KnowledgeMetricsRowError";
    this.code = code;
  }
}

/** Same selected-site scope as core. These seven tables all store site_id. */
export type KnowledgeMetricsExportContext = CoreSourceScope;

export type KnowledgeLocale = "en" | "ru" | "simple";
export type KnowledgeKind = "text" | "faq";
export type KnowledgeSourceState = "ready" | "archived";
export type KnowledgeVersionState = "indexing" | "ready";
export type ServiceCycleState = "pending" | "answered" | "closed_without_reply";
export type CsatRatingValue = "good" | "bad";

export interface BusinessInterval {
  readonly start: string;
  readonly end: string;
}

export interface BusinessWeeklyInterval extends BusinessInterval {
  readonly day: number;
}

export interface BusinessException {
  readonly date: string;
  readonly intervals: readonly BusinessInterval[];
}

/** Versioned schedule stored on business_schedules and copied into schedule_snapshot. */
export interface PortableBusinessSchedule {
  readonly timezone: string;
  readonly weekly: readonly BusinessWeeklyInterval[];
  readonly exceptions: readonly BusinessException[];
}

export interface KnowledgeSourceRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly site_id: string;
  readonly title: string;
  readonly body: string;
  readonly published: boolean;
  readonly version: number;
  readonly kind: KnowledgeKind;
  readonly locale: KnowledgeLocale;
  readonly state: KnowledgeSourceState;
  readonly current_version_id: string | null;
  readonly draft_version_id: string | null;
  readonly url: string | null;
  readonly public_url_allowed: boolean;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface KnowledgeSourceVersionRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly site_id: string;
  readonly source_id: string;
  readonly version: number;
  readonly title: string;
  readonly body: string;
  readonly locale: KnowledgeLocale;
  readonly content_hash: string;
  readonly state: KnowledgeVersionState;
  readonly created_at: string;
}

export interface KnowledgeChunkRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly site_id: string;
  readonly source_id: string;
  readonly source_version_id: string;
  readonly source_version: number;
  readonly ordinal: number;
  readonly body: string;
  readonly locale: KnowledgeLocale;
}

export interface BusinessScheduleRow {
  readonly workspace_id: string;
  readonly site_id: string;
  readonly version: number;
  readonly timezone: string;
  readonly weekly: readonly BusinessWeeklyInterval[];
  readonly exceptions: readonly BusinessException[];
  readonly created_at: string;
}

export interface ServiceCycleRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly site_id: string;
  readonly conversation_id: string;
  readonly cycle_no: number;
  readonly opened_at: string;
  readonly schedule_version: number | null;
  readonly schedule_snapshot: PortableBusinessSchedule;
  readonly due_at: string | null;
  readonly escalation_due_at: string | null;
  readonly scheduling_reason: "NO_OPENING" | null;
  readonly state: ServiceCycleState;
  readonly answered_at: string | null;
  readonly closed_at: string | null;
  readonly business_seconds: number | null;
  readonly breached_at: string | null;
  readonly escalated_at: string | null;
}

export interface CsatRatingRow {
  readonly workspace_id: string;
  readonly site_id: string;
  readonly conversation_id: string;
  readonly resolution_no: number;
  readonly rating: CsatRatingValue;
  readonly created_at: string;
}

export interface AiConfirmedResolutionRow {
  readonly workspace_id: string;
  readonly site_id: string;
  readonly conversation_id: string;
  readonly resolution_no: number;
  readonly trigger_seq: string;
  readonly confirmed_at: string;
}

export interface KnowledgeMetricsRowMap {
  knowledge_sources: KnowledgeSourceRow;
  knowledge_source_versions: KnowledgeSourceVersionRow;
  knowledge_chunks: KnowledgeChunkRow;
  business_schedules: BusinessScheduleRow;
  service_cycles: ServiceCycleRow;
  csat_ratings: CsatRatingRow;
  ai_confirmed_resolutions: AiConfirmedResolutionRow;
}

/**
 * Keys stripped because they are derived, joined runtime, or auth-shaped.
 * search is the generated tsvector. embedding is not a column in 0008–0042;
 * a dump key of that name is still dropped. import_job_url is the joined
 * knowledge_import_jobs.url on a version row, not a version column.
 */
export const KNOWLEDGE_DERIVED_DROPS = [
  "search",
  "embedding",
  "import_job_url",
  "requested_by",
  "request_key",
  "input_hash",
  "lease_token",
  "lease_until",
  "fence",
  "attempts",
  "error_code",
  "candidate_version_id",
  "user_id",
  "membership_id",
  "run_id",
  "comment",
] as const;

export type KnowledgeDerivedDrop = (typeof KNOWLEDGE_DERIVED_DROPS)[number];

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SIGNED_DECIMAL_RE = /^(0|-?[1-9][0-9]{0,18})$/;
const TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.(\d{1,6}))?Z$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const CLOCK_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PG_INT_MIN = -2147483648;
const PG_INT_MAX = 2147483647;
const PG_BIGINT_MIN = -9223372036854775808n;
const PG_BIGINT_MAX = 9223372036854775807n;
/** knowledge_sources.url and similar unconstrained text. Archive ceiling only. */
const UNBOUNDED_TEXT = 100_000;
/** 0031 char_length ceiling. Legacy multibyte bodies may exceed 100 KiB UTF-8. */
const SOURCE_BODY_POINTS = 102_400;
const TITLE_POINTS = 200;
const CHUNK_BODY_POINTS = 4_000;
const WEEKLY_MAX = 336;
const EXCEPTIONS_MAX = 4_000;
const INTERVALS_PER_DAY = 48;

const LOCALES = ["en", "ru", "simple"] as const;
const KINDS = ["text", "faq"] as const;
const SOURCE_STATES = ["ready", "archived"] as const;
const VERSION_STATES = ["indexing", "ready"] as const;
const CYCLE_STATES = ["pending", "answered", "closed_without_reply"] as const;
const RATINGS = ["good", "bad"] as const;

const SOURCE_KEYS = [
  "id",
  "workspace_id",
  "site_id",
  "title",
  "body",
  "published",
  "version",
  "kind",
  "locale",
  "state",
  "current_version_id",
  "draft_version_id",
  "url",
  "public_url_allowed",
  "created_at",
  "updated_at",
] as const;
const VERSION_KEYS = [
  "id",
  "workspace_id",
  "site_id",
  "source_id",
  "version",
  "title",
  "body",
  "locale",
  "content_hash",
  "state",
  "created_at",
] as const;
const CHUNK_KEYS = [
  "id",
  "workspace_id",
  "site_id",
  "source_id",
  "source_version_id",
  "source_version",
  "ordinal",
  "body",
  "locale",
] as const;
const SCHEDULE_KEYS = [
  "workspace_id",
  "site_id",
  "version",
  "timezone",
  "weekly",
  "exceptions",
  "created_at",
] as const;
const CYCLE_KEYS = [
  "id",
  "workspace_id",
  "site_id",
  "conversation_id",
  "cycle_no",
  "opened_at",
  "schedule_version",
  "schedule_snapshot",
  "due_at",
  "escalation_due_at",
  "scheduling_reason",
  "state",
  "answered_at",
  "closed_at",
  "business_seconds",
  "breached_at",
  "escalated_at",
] as const;
const CSAT_KEYS = [
  "workspace_id",
  "site_id",
  "conversation_id",
  "resolution_no",
  "rating",
  "created_at",
] as const;
const AI_KEYS = [
  "workspace_id",
  "site_id",
  "conversation_id",
  "resolution_no",
  "trigger_seq",
  "confirmed_at",
] as const;

function fail(code: KnowledgeMetricsRowCode): never {
  throw new KnowledgeMetricsRowError(code);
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
  if (typeof value !== "string" || !UUID_RE.test(value)) fail("knowledge_uuid");
  return value;
}

function nullableUuid(value: unknown): string | null {
  if (value === null) return null;
  return uuid(value);
}

function timestamp(value: unknown): string {
  if (value instanceof Date) fail("knowledge_timestamp");
  if (typeof value !== "string" || !TS_RE.test(value))
    fail("knowledge_timestamp");
  const match = TS_RE.exec(value);
  if (!match) fail("knowledge_timestamp");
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
    fail("knowledge_timestamp");
  const asUtc = new Date(0);
  asUtc.setUTCFullYear(year, month - 1, day);
  asUtc.setUTCHours(hour, minute, second, 0);
  if (
    asUtc.getUTCFullYear() !== year ||
    asUtc.getUTCMonth() !== month - 1 ||
    asUtc.getUTCDate() !== day
  )
    fail("knowledge_timestamp");
  return value;
}

function nullableTimestamp(value: unknown): string | null {
  if (value === null) return null;
  return timestamp(value);
}

function pgInt(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value))
    fail("knowledge_bound");
  if (value < min || value > max) fail("knowledge_bound");
  return value;
}

function exportPgInt(value: unknown, min: number, max: number): number {
  if (typeof value === "string" && /^(0|-?[1-9][0-9]{0,9})$/.test(value)) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) fail("knowledge_bound");
    return pgInt(parsed, min, max);
  }
  return pgInt(value, min, max);
}

function signedDecimal(value: unknown): string {
  if (typeof value !== "string" || !SIGNED_DECIMAL_RE.test(value))
    fail("knowledge_decimal");
  let parsed: bigint;
  try {
    parsed = BigInt(value);
  } catch {
    fail("knowledge_decimal");
  }
  if (parsed < PG_BIGINT_MIN || parsed > PG_BIGINT_MAX)
    fail("knowledge_decimal");
  return value;
}

function exportSignedDecimal(value: unknown): string {
  if (typeof value === "bigint") return signedDecimal(value.toString());
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) fail("knowledge_decimal");
    return signedDecimal(String(value));
  }
  return signedDecimal(value);
}

function textPoints(value: unknown, maxPoints: number, minPoints = 0): string {
  if (typeof value !== "string" || value.includes("\0"))
    fail("knowledge_bound");
  const points = codePoints(value);
  if (points < minPoints || points > maxPoints) fail("knowledge_bound");
  return value;
}

function nullableText(value: unknown, maxPoints: number): string | null {
  if (value === null) return null;
  return textPoints(value, maxPoints, 0);
}

function enumValue<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !allowed.includes(value as T))
    fail("knowledge_enum");
  return value as T;
}

function bool(value: unknown): boolean {
  if (typeof value !== "boolean") fail("knowledge_type");
  return value;
}

function exact(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (!isRecord(value)) fail("knowledge_type");
  const present = Object.keys(value);
  if (present.length !== keys.length) {
    const allowed = new Set<string>(keys);
    for (const key of present) {
      if (!allowed.has(key)) fail("knowledge_unknown_field");
    }
    fail("knowledge_type");
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) fail("knowledge_type");
  }
  return value;
}

function dbRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) fail("knowledge_type");
  return value;
}

function read(row: Record<string, unknown>, key: string): unknown {
  if (!Object.hasOwn(row, key)) fail("knowledge_type");
  return row[key];
}

function entityName(value: string): KnowledgeMetricsEntityName {
  if (!(KNOWLEDGE_METRICS_ENTITY_NAMES as readonly string[]).includes(value))
    fail("knowledge_entity");
  return value as KnowledgeMetricsEntityName;
}

function scopeOf(scope: CoreSourceScope): {
  workspaceId: string;
  sites: Set<string>;
} {
  const workspaceId = uuid(scope.workspaceId);
  if (!Array.isArray(scope.selectedSiteIds)) fail("knowledge_scope");
  const sites = new Set<string>();
  for (const id of scope.selectedSiteIds) {
    const parsed = uuid(id);
    if (sites.has(parsed)) fail("knowledge_scope");
    sites.add(parsed);
  }
  return { workspaceId, sites };
}

function requireWorkspace(rowWorkspace: string, workspaceId: string): void {
  if (rowWorkspace !== workspaceId) fail("knowledge_scope");
}

function requireSite(siteId: string, sites: Set<string>): void {
  if (!sites.has(siteId)) fail("knowledge_scope");
}

function bindScope(
  workspaceId: string,
  siteId: string,
  scope: { workspaceId: string; sites: Set<string> },
): void {
  requireWorkspace(workspaceId, scope.workspaceId);
  requireSite(siteId, scope.sites);
}

/**
 * SHA-256 of the version body bytes. Matches knowledge/service.ts
 * createHash('sha256').update(body) and the 0027 backfill digest(body,'sha256').
 * Title is not part of the hash. The stored body is not re-normalized here.
 */
export function knowledgeBodyHash(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

function contentHash(body: string, value: unknown): string {
  if (typeof value !== "string" || !HASH_RE.test(value)) fail("knowledge_hash");
  if (value !== knowledgeBodyHash(body)) fail("knowledge_hash");
  return value;
}

/**
 * knowledge_sources.url is unconstrained text. The copied knowledge service
 * stores knowledge_import_jobs.url verbatim and has no normalizer. Userinfo
 * is the credential slot: export removes it from an http(s) URL; parse rejects
 * it. Other spellings, including query strings, stay as stored.
 */
function stripUserinfo(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return text;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return text;
  if (url.username === "" && url.password === "") return text;
  url.username = "";
  url.password = "";
  return url.toString();
}

function exportUrl(value: unknown): string | null {
  const text = nullableText(value, UNBOUNDED_TEXT);
  if (text === null) return null;
  return stripUserinfo(text);
}

function parseUrl(value: unknown): string | null {
  const text = nullableText(value, UNBOUNDED_TEXT);
  if (text === null) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return text;
  }
  if (
    (url.protocol === "http:" || url.protocol === "https:") &&
    (url.username !== "" || url.password !== "")
  )
    fail("knowledge_refused");
  return text;
}

function timezoneValue(value: unknown): string {
  const text = textPoints(value, 100, 1);
  if (text.startsWith("+") || text.startsWith("-")) fail("knowledge_bound");
  try {
    Intl.DateTimeFormat("en-US", { timeZone: text });
  } catch {
    fail("knowledge_bound");
  }
  return text;
}

function minuteOf(value: unknown, end = false): number {
  if (end && value === "24:00") return 1440;
  if (typeof value !== "string" || !CLOCK_RE.test(value))
    fail("knowledge_bound");
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

function oneInterval(value: unknown): BusinessInterval {
  if (!isRecord(value)) fail("knowledge_type");
  const keys = Object.keys(value);
  for (const key of keys) {
    if (key !== "start" && key !== "end") fail("knowledge_unknown_field");
  }
  if (!Object.hasOwn(value, "start") || !Object.hasOwn(value, "end"))
    fail("knowledge_type");
  const start = minuteOf(value.start);
  const end = minuteOf(value.end, true);
  if (start >= end) fail("knowledge_bound");
  return { start: value.start as string, end: value.end as string };
}

function intervalsOverlap(values: readonly BusinessInterval[]): void {
  if (values.length > INTERVALS_PER_DAY) fail("knowledge_bound");
  const sorted = [...values].sort((a, b) => a.start.localeCompare(b.start));
  let previous = -1;
  for (const row of sorted) {
    const start = minuteOf(row.start);
    const end = minuteOf(row.end, true);
    if (start < previous) fail("knowledge_bound");
    previous = end;
  }
}

function plainDate(value: unknown): string {
  if (typeof value !== "string" || !DATE_RE.test(value))
    fail("knowledge_bound");
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1) fail("knowledge_bound");
  const asUtc = new Date(0);
  asUtc.setUTCFullYear(year, month - 1, day);
  asUtc.setUTCHours(0, 0, 0, 0);
  if (
    asUtc.getUTCFullYear() !== year ||
    asUtc.getUTCMonth() !== month - 1 ||
    asUtc.getUTCDate() !== day
  )
    fail("knowledge_bound");
  return value;
}

/**
 * Same bounds as notifications/schedule.ts validateSchedule: weekly day 1..7,
 * at most 336 weekly rows, at most 48 intervals per day, non-overlapping after
 * a start sort (adjacent end==next start is allowed), exceptions unique real
 * dates, at most 4000. Extra JSON keys are rejected. Order is preserved.
 */
export function portableSchedule(value: unknown): PortableBusinessSchedule {
  if (!isRecord(value)) fail("knowledge_type");
  const keys = Object.keys(value);
  for (const key of keys) {
    if (key !== "timezone" && key !== "weekly" && key !== "exceptions")
      fail("knowledge_unknown_field");
  }
  if (
    !Object.hasOwn(value, "timezone") ||
    !Object.hasOwn(value, "weekly") ||
    !Object.hasOwn(value, "exceptions")
  )
    fail("knowledge_type");
  const timezone = timezoneValue(value.timezone);
  if (!Array.isArray(value.weekly) || value.weekly.length > WEEKLY_MAX)
    fail("knowledge_bound");
  if (
    !Array.isArray(value.exceptions) ||
    value.exceptions.length > EXCEPTIONS_MAX
  )
    fail("knowledge_bound");
  const weekly: BusinessWeeklyInterval[] = [];
  for (const row of value.weekly) {
    if (!isRecord(row)) fail("knowledge_type");
    for (const key of Object.keys(row)) {
      if (key !== "day" && key !== "start" && key !== "end")
        fail("knowledge_unknown_field");
    }
    if (!Object.hasOwn(row, "day")) fail("knowledge_type");
    const day = pgInt(row.day, 1, 7);
    const interval = oneInterval({ start: row.start, end: row.end });
    weekly.push({ day, start: interval.start, end: interval.end });
  }
  for (let day = 1; day <= 7; day += 1)
    intervalsOverlap(weekly.filter((row) => row.day === day));
  const dates = new Set<string>();
  const exceptions: BusinessException[] = [];
  for (const row of value.exceptions) {
    if (!isRecord(row)) fail("knowledge_type");
    for (const key of Object.keys(row)) {
      if (key !== "date" && key !== "intervals")
        fail("knowledge_unknown_field");
    }
    if (!Object.hasOwn(row, "date") || !Object.hasOwn(row, "intervals"))
      fail("knowledge_type");
    const date = plainDate(row.date);
    if (dates.has(date)) fail("knowledge_bound");
    dates.add(date);
    if (!Array.isArray(row.intervals)) fail("knowledge_type");
    const parsed: BusinessInterval[] = [];
    for (const interval of row.intervals) parsed.push(oneInterval(interval));
    intervalsOverlap(parsed);
    exceptions.push({ date, intervals: parsed });
  }
  return { timezone, weekly, exceptions };
}

function finiteSeconds(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    fail("knowledge_bound");
  return value;
}

function cycleInvariants(row: ServiceCycleRow): void {
  const answered = row.state === "answered";
  if (answered !== (row.answered_at !== null)) fail("knowledge_refused");
  if (answered !== (row.business_seconds !== null)) fail("knowledge_refused");
  if ((row.state === "pending") !== (row.closed_at === null))
    fail("knowledge_refused");
  if (row.escalated_at !== null && row.breached_at === null)
    fail("knowledge_refused");
}

function schedulingReason(value: unknown): "NO_OPENING" | null {
  if (value === null) return null;
  if (value !== "NO_OPENING") fail("knowledge_enum");
  return "NO_OPENING";
}

function projectSource(row: Record<string, unknown>): KnowledgeSourceRow {
  return {
    id: uuid(read(row, "id")),
    workspace_id: uuid(read(row, "workspace_id")),
    site_id: uuid(read(row, "site_id")),
    title: textPoints(read(row, "title"), TITLE_POINTS, 1),
    body: textPoints(read(row, "body"), SOURCE_BODY_POINTS, 1),
    published: bool(read(row, "published")),
    version: exportPgInt(read(row, "version"), PG_INT_MIN, PG_INT_MAX),
    kind: enumValue(read(row, "kind"), KINDS),
    locale: enumValue(read(row, "locale"), LOCALES),
    state: enumValue(read(row, "state"), SOURCE_STATES),
    current_version_id: nullableUuid(read(row, "current_version_id")),
    draft_version_id: nullableUuid(read(row, "draft_version_id")),
    url: exportUrl(read(row, "url")),
    public_url_allowed: bool(read(row, "public_url_allowed")),
    created_at: timestamp(read(row, "created_at")),
    updated_at: timestamp(read(row, "updated_at")),
  };
}

function parseSource(value: unknown): KnowledgeSourceRow {
  const row = exact(value, SOURCE_KEYS);
  return {
    id: uuid(row.id),
    workspace_id: uuid(row.workspace_id),
    site_id: uuid(row.site_id),
    title: textPoints(row.title, TITLE_POINTS, 1),
    body: textPoints(row.body, SOURCE_BODY_POINTS, 1),
    published: bool(row.published),
    version: pgInt(row.version, PG_INT_MIN, PG_INT_MAX),
    kind: enumValue(row.kind, KINDS),
    locale: enumValue(row.locale, LOCALES),
    state: enumValue(row.state, SOURCE_STATES),
    current_version_id: nullableUuid(row.current_version_id),
    draft_version_id: nullableUuid(row.draft_version_id),
    url: parseUrl(row.url),
    public_url_allowed: bool(row.public_url_allowed),
    created_at: timestamp(row.created_at),
    updated_at: timestamp(row.updated_at),
  };
}

function projectVersion(
  row: Record<string, unknown>,
): KnowledgeSourceVersionRow {
  const body = textPoints(read(row, "body"), SOURCE_BODY_POINTS, 1);
  return {
    id: uuid(read(row, "id")),
    workspace_id: uuid(read(row, "workspace_id")),
    site_id: uuid(read(row, "site_id")),
    source_id: uuid(read(row, "source_id")),
    version: exportPgInt(read(row, "version"), 1, PG_INT_MAX),
    title: textPoints(read(row, "title"), TITLE_POINTS, 1),
    body,
    locale: enumValue(read(row, "locale"), LOCALES),
    content_hash: contentHash(body, read(row, "content_hash")),
    state: enumValue(read(row, "state"), VERSION_STATES),
    created_at: timestamp(read(row, "created_at")),
  };
}

function parseVersion(value: unknown): KnowledgeSourceVersionRow {
  const row = exact(value, VERSION_KEYS);
  const body = textPoints(row.body, SOURCE_BODY_POINTS, 1);
  return {
    id: uuid(row.id),
    workspace_id: uuid(row.workspace_id),
    site_id: uuid(row.site_id),
    source_id: uuid(row.source_id),
    version: pgInt(row.version, 1, PG_INT_MAX),
    title: textPoints(row.title, TITLE_POINTS, 1),
    body,
    locale: enumValue(row.locale, LOCALES),
    content_hash: contentHash(body, row.content_hash),
    state: enumValue(row.state, VERSION_STATES),
    created_at: timestamp(row.created_at),
  };
}

function projectChunk(row: Record<string, unknown>): KnowledgeChunkRow {
  return {
    id: uuid(read(row, "id")),
    workspace_id: uuid(read(row, "workspace_id")),
    site_id: uuid(read(row, "site_id")),
    source_id: uuid(read(row, "source_id")),
    source_version_id: uuid(read(row, "source_version_id")),
    source_version: exportPgInt(
      read(row, "source_version"),
      PG_INT_MIN,
      PG_INT_MAX,
    ),
    ordinal: exportPgInt(read(row, "ordinal"), PG_INT_MIN, PG_INT_MAX),
    body: textPoints(read(row, "body"), CHUNK_BODY_POINTS, 0),
    locale: enumValue(read(row, "locale"), LOCALES),
  };
}

function parseChunk(value: unknown): KnowledgeChunkRow {
  const row = exact(value, CHUNK_KEYS);
  return {
    id: uuid(row.id),
    workspace_id: uuid(row.workspace_id),
    site_id: uuid(row.site_id),
    source_id: uuid(row.source_id),
    source_version_id: uuid(row.source_version_id),
    source_version: pgInt(row.source_version, PG_INT_MIN, PG_INT_MAX),
    ordinal: pgInt(row.ordinal, PG_INT_MIN, PG_INT_MAX),
    body: textPoints(row.body, CHUNK_BODY_POINTS, 0),
    locale: enumValue(row.locale, LOCALES),
  };
}

function projectSchedule(row: Record<string, unknown>): BusinessScheduleRow {
  const schedule = portableSchedule({
    timezone: read(row, "timezone"),
    weekly: read(row, "weekly"),
    exceptions: read(row, "exceptions"),
  });
  return {
    workspace_id: uuid(read(row, "workspace_id")),
    site_id: uuid(read(row, "site_id")),
    version: exportPgInt(read(row, "version"), 1, PG_INT_MAX),
    timezone: schedule.timezone,
    weekly: schedule.weekly,
    exceptions: schedule.exceptions,
    created_at: timestamp(read(row, "created_at")),
  };
}

function parseSchedule(value: unknown): BusinessScheduleRow {
  const row = exact(value, SCHEDULE_KEYS);
  const schedule = portableSchedule({
    timezone: row.timezone,
    weekly: row.weekly,
    exceptions: row.exceptions,
  });
  return {
    workspace_id: uuid(row.workspace_id),
    site_id: uuid(row.site_id),
    version: pgInt(row.version, 1, PG_INT_MAX),
    timezone: schedule.timezone,
    weekly: schedule.weekly,
    exceptions: schedule.exceptions,
    created_at: timestamp(row.created_at),
  };
}

function projectCycle(row: Record<string, unknown>): ServiceCycleRow {
  const parsed: ServiceCycleRow = {
    id: uuid(read(row, "id")),
    workspace_id: uuid(read(row, "workspace_id")),
    site_id: uuid(read(row, "site_id")),
    conversation_id: uuid(read(row, "conversation_id")),
    cycle_no: exportPgInt(read(row, "cycle_no"), 1, PG_INT_MAX),
    opened_at: timestamp(read(row, "opened_at")),
    schedule_version:
      read(row, "schedule_version") === null
        ? null
        : exportPgInt(read(row, "schedule_version"), 1, PG_INT_MAX),
    schedule_snapshot: portableSchedule(read(row, "schedule_snapshot")),
    due_at: nullableTimestamp(read(row, "due_at")),
    escalation_due_at: nullableTimestamp(read(row, "escalation_due_at")),
    scheduling_reason: schedulingReason(read(row, "scheduling_reason")),
    state: enumValue(read(row, "state"), CYCLE_STATES),
    answered_at: nullableTimestamp(read(row, "answered_at")),
    closed_at: nullableTimestamp(read(row, "closed_at")),
    business_seconds: finiteSeconds(read(row, "business_seconds")),
    breached_at: nullableTimestamp(read(row, "breached_at")),
    escalated_at: nullableTimestamp(read(row, "escalated_at")),
  };
  cycleInvariants(parsed);
  return parsed;
}

function parseCycle(value: unknown): ServiceCycleRow {
  const row = exact(value, CYCLE_KEYS);
  const parsed: ServiceCycleRow = {
    id: uuid(row.id),
    workspace_id: uuid(row.workspace_id),
    site_id: uuid(row.site_id),
    conversation_id: uuid(row.conversation_id),
    cycle_no: pgInt(row.cycle_no, 1, PG_INT_MAX),
    opened_at: timestamp(row.opened_at),
    schedule_version:
      row.schedule_version === null
        ? null
        : pgInt(row.schedule_version, 1, PG_INT_MAX),
    schedule_snapshot: portableSchedule(row.schedule_snapshot),
    due_at: nullableTimestamp(row.due_at),
    escalation_due_at: nullableTimestamp(row.escalation_due_at),
    scheduling_reason: schedulingReason(row.scheduling_reason),
    state: enumValue(row.state, CYCLE_STATES),
    answered_at: nullableTimestamp(row.answered_at),
    closed_at: nullableTimestamp(row.closed_at),
    business_seconds: finiteSeconds(row.business_seconds),
    breached_at: nullableTimestamp(row.breached_at),
    escalated_at: nullableTimestamp(row.escalated_at),
  };
  cycleInvariants(parsed);
  return parsed;
}

function projectCsat(row: Record<string, unknown>): CsatRatingRow {
  return {
    workspace_id: uuid(read(row, "workspace_id")),
    site_id: uuid(read(row, "site_id")),
    conversation_id: uuid(read(row, "conversation_id")),
    resolution_no: exportPgInt(read(row, "resolution_no"), 1, PG_INT_MAX),
    rating: enumValue(read(row, "rating"), RATINGS),
    created_at: timestamp(read(row, "created_at")),
  };
}

function parseCsat(value: unknown): CsatRatingRow {
  const row = exact(value, CSAT_KEYS);
  return {
    workspace_id: uuid(row.workspace_id),
    site_id: uuid(row.site_id),
    conversation_id: uuid(row.conversation_id),
    resolution_no: pgInt(row.resolution_no, 1, PG_INT_MAX),
    rating: enumValue(row.rating, RATINGS),
    created_at: timestamp(row.created_at),
  };
}

function projectAi(row: Record<string, unknown>): AiConfirmedResolutionRow {
  return {
    workspace_id: uuid(read(row, "workspace_id")),
    site_id: uuid(read(row, "site_id")),
    conversation_id: uuid(read(row, "conversation_id")),
    resolution_no: exportPgInt(read(row, "resolution_no"), 1, PG_INT_MAX),
    trigger_seq: exportSignedDecimal(read(row, "trigger_seq")),
    confirmed_at: timestamp(read(row, "confirmed_at")),
  };
}

function parseAi(value: unknown): AiConfirmedResolutionRow {
  const row = exact(value, AI_KEYS);
  return {
    workspace_id: uuid(row.workspace_id),
    site_id: uuid(row.site_id),
    conversation_id: uuid(row.conversation_id),
    resolution_no: pgInt(row.resolution_no, 1, PG_INT_MAX),
    trigger_seq: signedDecimal(row.trigger_seq),
    confirmed_at: timestamp(row.confirmed_at),
  };
}

function projectUnchecked<E extends KnowledgeMetricsEntityName>(
  entity: E,
  row: Record<string, unknown>,
): KnowledgeMetricsRowMap[E] {
  switch (entity) {
    case "knowledge_sources":
      return projectSource(row) as KnowledgeMetricsRowMap[E];
    case "knowledge_source_versions":
      return projectVersion(row) as KnowledgeMetricsRowMap[E];
    case "knowledge_chunks":
      return projectChunk(row) as KnowledgeMetricsRowMap[E];
    case "business_schedules":
      return projectSchedule(row) as KnowledgeMetricsRowMap[E];
    case "service_cycles":
      return projectCycle(row) as KnowledgeMetricsRowMap[E];
    case "csat_ratings":
      return projectCsat(row) as KnowledgeMetricsRowMap[E];
    case "ai_confirmed_resolutions":
      return projectAi(row) as KnowledgeMetricsRowMap[E];
    default:
      return fail("knowledge_entity");
  }
}

function parseUnchecked<E extends KnowledgeMetricsEntityName>(
  entity: E,
  value: unknown,
): KnowledgeMetricsRowMap[E] {
  switch (entity) {
    case "knowledge_sources":
      return parseSource(value) as KnowledgeMetricsRowMap[E];
    case "knowledge_source_versions":
      return parseVersion(value) as KnowledgeMetricsRowMap[E];
    case "knowledge_chunks":
      return parseChunk(value) as KnowledgeMetricsRowMap[E];
    case "business_schedules":
      return parseSchedule(value) as KnowledgeMetricsRowMap[E];
    case "service_cycles":
      return parseCycle(value) as KnowledgeMetricsRowMap[E];
    case "csat_ratings":
      return parseCsat(value) as KnowledgeMetricsRowMap[E];
    case "ai_confirmed_resolutions":
      return parseAi(value) as KnowledgeMetricsRowMap[E];
    default:
      return fail("knowledge_entity");
  }
}

export function projectKnowledgeMetricsRow<
  E extends KnowledgeMetricsEntityName,
>(
  entity: E,
  raw: unknown,
  context: KnowledgeMetricsExportContext,
): KnowledgeMetricsRowMap[E] {
  const name = entityName(entity);
  const row = projectUnchecked(name, dbRecord(raw));
  bindScope(row.workspace_id, row.site_id, scopeOf(context));
  return row as KnowledgeMetricsRowMap[E];
}

export function parseKnowledgeMetricsRow<E extends KnowledgeMetricsEntityName>(
  entity: E,
  value: unknown,
  scope: CoreSourceScope,
): KnowledgeMetricsRowMap[E] {
  const name = entityName(entity);
  const row = parseUnchecked(name, value);
  bindScope(row.workspace_id, row.site_id, scopeOf(scope));
  return row as KnowledgeMetricsRowMap[E];
}

/**
 * Derived and credential-shaped keys present on the raw object and omitted
 * from the portable row. Unknown secret keys that are not in this list are
 * still omitted by projection and rejected by parse; they are not named here.
 * import_job_url is reported when a version row carries a joined url key.
 */
export function knowledgeMetricsDrops(
  entity: KnowledgeMetricsEntityName,
  raw: unknown,
): readonly KnowledgeDerivedDrop[] {
  entityName(entity);
  const row = dbRecord(raw);
  const found: KnowledgeDerivedDrop[] = [];
  for (const key of KNOWLEDGE_DERIVED_DROPS) {
    if (key === "import_job_url") continue;
    if (Object.hasOwn(row, key)) found.push(key);
  }
  if (entity === "knowledge_source_versions" && Object.hasOwn(row, "url"))
    found.push("import_job_url");
  return found;
}
