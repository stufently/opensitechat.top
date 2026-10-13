/**
 * Portable projections for the eight core entities.
 * Parsing checks shape and source scope only. A successful parse is not a
 * trust, permission, lifecycle, or mode proof. Those come from destination
 * configuration and the migration authority port, not from this row.
 */

export const CORE_ENTITY_NAMES = [
  "workspace",
  "sites",
  "site_origins",
  "visitors",
  "contacts",
  "conversations",
  "messages",
  "attachments",
] as const;

export type CoreEntityName = (typeof CORE_ENTITY_NAMES)[number];

export const CoreRowCodes = {
  core_entity: "core_entity",
  core_type: "core_type",
  core_unknown_field: "core_unknown_field",
  core_scope: "core_scope",
  core_enum: "core_enum",
  core_bound: "core_bound",
  core_timestamp: "core_timestamp",
  core_uuid: "core_uuid",
  core_decimal: "core_decimal",
  core_hash: "core_hash",
  core_refused: "core_refused",
} as const;

export type CoreRowCode = (typeof CoreRowCodes)[keyof typeof CoreRowCodes];

export class CoreRowError extends Error {
  readonly code: CoreRowCode;
  constructor(code: CoreRowCode) {
    super(code);
    this.name = "CoreRowError";
    this.code = code;
  }
}

export interface CoreSourceScope {
  readonly workspaceId: string;
  readonly selectedSiteIds: readonly string[];
}

/** Export scope plus an explicit site_engagement.settings join for sites. */
export interface CoreExportContext extends CoreSourceScope {
  readonly siteEngagement?: unknown;
}

export interface EngagementStarter {
  readonly label: string;
  readonly text: string;
}

export interface EngagementInvitation {
  readonly enabled: boolean;
  readonly path_prefix: string;
  readonly delay_seconds: number;
  readonly text: string;
}

export interface SiteEngagement {
  readonly starters: readonly EngagementStarter[];
  readonly invitation: EngagementInvitation | null;
}

export interface SiteSettings {
  readonly color?: string;
  readonly title?: string;
  readonly greeting?: string;
  readonly offline_text?: string;
  readonly position?: "left" | "right";
  readonly fallback_contact?: string;
  readonly collect_page_url?: boolean;
}

export interface WorkspaceRow {
  readonly id: string;
  readonly name: string;
  readonly retention_days: number;
  readonly pending_retention_days: number | null;
  readonly retention_delete_after: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface SiteRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly name: string;
  readonly default_locale: "en" | "ru";
  readonly timezone: string;
  readonly settings: SiteSettings;
  readonly engagement: SiteEngagement | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface SiteOriginRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly site_id: string;
  readonly origin: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface VisitorRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly site_id: string;
  readonly external_user_id: string | null;
  readonly blocked_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ContactRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly site_id: string;
  readonly visitor_id: string;
  readonly display_name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ConversationRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly site_id: string;
  readonly visitor_id: string;
  readonly previous_id: string | null;
  readonly status: "open" | "pending" | "resolved" | "spam";
  readonly resolution_no: number;
  readonly next_seq: string;
  readonly last_public_seq: string;
  readonly retention_floor: string;
  readonly public_retention_floor: string;
  readonly visibility_epoch: number;
  readonly historical_assignee_id: string | null;
  readonly opened_at: string;
  readonly resolved_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface MessageRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly site_id: string;
  readonly conversation_id: string;
  readonly seq: string;
  readonly public_seq: string | null;
  readonly sender_kind: "visitor" | "agent" | "ai";
  readonly sender_id: string | null;
  readonly visibility: "public" | "private";
  readonly body: string;
  readonly created_at: string;
}

export interface AttachmentRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly site_id: string;
  readonly visitor_id: string;
  readonly conversation_id: string;
  readonly message_id: string;
  readonly ordinal: number;
  readonly mime: string;
  readonly filename: string | null;
  readonly byte_size: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly sha256: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface CoreRowMap {
  workspace: WorkspaceRow;
  sites: SiteRow;
  site_origins: SiteOriginRow;
  visitors: VisitorRow;
  contacts: ContactRow;
  conversations: ConversationRow;
  messages: MessageRow;
  attachments: AttachmentRow;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const DECIMAL_RE = /^(0|[1-9][0-9]{0,18})$/;
const TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.(\d{1,6}))?Z$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MIME_RE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
const PG_INT_MAX = 2147483647;
const PG_BIGINT_MAX = 9223372036854775807n;
const UNBOUNDED_TEXT = 100_000;
const ATTACHMENT_BYTES_MAX = 5_242_880;
const FILENAME_POINTS = 160;
/** RetentionService accepts active and pending days only inside this range. */
const RETENTION_DAYS_MIN = 1;
const RETENTION_DAYS_MAX = 36_500;
/**
 * Future export SQL must render each timestamptz before this projection.
 * A JS Date already dropped microseconds, so it is not a legal input:
 * to_char(<column> AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
 */

const SETTINGS_KEYS = [
  "color",
  "title",
  "greeting",
  "offline_text",
  "position",
  "fallback_contact",
  "collect_page_url",
] as const;

const WORKSPACE_KEYS = [
  "id",
  "name",
  "retention_days",
  "pending_retention_days",
  "retention_delete_after",
  "created_at",
  "updated_at",
] as const;

const SITE_KEYS = [
  "id",
  "workspace_id",
  "name",
  "default_locale",
  "timezone",
  "settings",
  "engagement",
  "created_at",
  "updated_at",
] as const;

const ORIGIN_KEYS = [
  "id",
  "workspace_id",
  "site_id",
  "origin",
  "created_at",
  "updated_at",
] as const;

const VISITOR_KEYS = [
  "id",
  "workspace_id",
  "site_id",
  "external_user_id",
  "blocked_at",
  "created_at",
  "updated_at",
] as const;

const CONTACT_KEYS = [
  "id",
  "workspace_id",
  "site_id",
  "visitor_id",
  "display_name",
  "email",
  "phone",
  "created_at",
  "updated_at",
] as const;

const CONVERSATION_KEYS = [
  "id",
  "workspace_id",
  "site_id",
  "visitor_id",
  "previous_id",
  "status",
  "resolution_no",
  "next_seq",
  "last_public_seq",
  "retention_floor",
  "public_retention_floor",
  "visibility_epoch",
  "historical_assignee_id",
  "opened_at",
  "resolved_at",
  "created_at",
  "updated_at",
] as const;

const MESSAGE_KEYS = [
  "id",
  "workspace_id",
  "site_id",
  "conversation_id",
  "seq",
  "public_seq",
  "sender_kind",
  "sender_id",
  "visibility",
  "body",
  "created_at",
] as const;

const ATTACHMENT_KEYS = [
  "id",
  "workspace_id",
  "site_id",
  "visitor_id",
  "conversation_id",
  "message_id",
  "ordinal",
  "mime",
  "filename",
  "byte_size",
  "width",
  "height",
  "sha256",
  "created_at",
  "updated_at",
] as const;

function fail(code: CoreRowCode): never {
  throw new CoreRowError(code);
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

function hasNul(value: string): boolean {
  return value.includes("\0");
}

function uuid(value: unknown): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) fail("core_uuid");
  return value;
}

function nullableUuid(value: unknown): string | null {
  if (value === null) return null;
  return uuid(value);
}

function timestamp(value: unknown): string {
  if (typeof value !== "string" || !TS_RE.test(value)) fail("core_timestamp");
  const match = TS_RE.exec(value);
  if (!match) fail("core_timestamp");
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
    fail("core_timestamp");
  const asUtc = new Date(0);
  asUtc.setUTCFullYear(year, month - 1, day);
  asUtc.setUTCHours(hour, minute, second, 0);
  if (
    asUtc.getUTCFullYear() !== year ||
    asUtc.getUTCMonth() !== month - 1 ||
    asUtc.getUTCDate() !== day
  )
    fail("core_timestamp");
  return value;
}

function exportTimestamp(value: unknown): string {
  if (typeof value !== "string") fail("core_timestamp");
  return timestamp(value);
}

function nullableTimestamp(value: unknown): string | null {
  if (value === null) return null;
  return timestamp(value);
}

function exportNullableTimestamp(value: unknown): string | null {
  if (value === null) return null;
  return exportTimestamp(value);
}

function pgInt(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) fail("core_bound");
  if (value < min || value > max) fail("core_bound");
  return value;
}

function exportPgInt(value: unknown, min: number, max: number): number {
  if (typeof value === "string" && /^(0|-?[1-9][0-9]{0,9})$/.test(value)) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) fail("core_bound");
    return pgInt(parsed, min, max);
  }
  return pgInt(value, min, max);
}

function decimal(value: unknown, min: bigint, max: bigint): string {
  if (typeof value !== "string" || !DECIMAL_RE.test(value))
    fail("core_decimal");
  let parsed: bigint;
  try {
    parsed = BigInt(value);
  } catch {
    fail("core_decimal");
  }
  if (parsed < min || parsed > max) fail("core_decimal");
  return value;
}

function exportDecimal(value: unknown, min: bigint, max: bigint): string {
  if (typeof value === "bigint") return decimal(value.toString(), min, max);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) fail("core_decimal");
    return decimal(String(value), min, max);
  }
  return decimal(value, min, max);
}

function textUnits(value: unknown, maxUnits: number, minUnits = 0): string {
  if (typeof value !== "string" || hasNul(value)) fail("core_bound");
  if (value.length < minUnits || value.length > maxUnits) fail("core_bound");
  return value;
}

function textPoints(value: unknown, maxPoints: number, minPoints = 0): string {
  if (typeof value !== "string" || hasNul(value)) fail("core_bound");
  const points = codePoints(value);
  if (points < minPoints || points > maxPoints) fail("core_bound");
  return value;
}

function nullableTextPoints(value: unknown, maxPoints: number): string | null {
  if (value === null) return null;
  return textPoints(value, maxPoints, 0);
}

function enumValue<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !allowed.includes(value as T))
    fail("core_enum");
  return value as T;
}

function exact(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (!isRecord(value)) fail("core_type");
  const present = Object.keys(value);
  if (present.length !== keys.length) {
    const allowed = new Set(keys);
    for (const key of present) {
      if (!allowed.has(key)) fail("core_unknown_field");
    }
    fail("core_type");
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) fail("core_type");
  }
  return value;
}

function dbRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) fail("core_type");
  return value;
}

function read(row: Record<string, unknown>, key: string): unknown {
  if (!Object.hasOwn(row, key)) fail("core_type");
  return row[key];
}

function scopeOf(scope: CoreSourceScope): {
  workspaceId: string;
  sites: Set<string>;
} {
  const workspaceId = uuid(scope.workspaceId);
  if (!Array.isArray(scope.selectedSiteIds)) fail("core_scope");
  const sites = new Set<string>();
  for (const id of scope.selectedSiteIds) {
    const parsed = uuid(id);
    if (sites.has(parsed)) fail("core_scope");
    sites.add(parsed);
  }
  return { workspaceId, sites };
}

function requireWorkspace(rowWorkspace: string, workspaceId: string): void {
  if (rowWorkspace !== workspaceId) fail("core_scope");
}

function requireSite(siteId: string, sites: Set<string>): void {
  if (!sites.has(siteId)) fail("core_scope");
}

function boundedPlain(value: unknown, maxPoints: number): string | null {
  if (value === null) return null;
  const text = textPoints(value, maxPoints, 0);
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || code === 127 || char === "/" || char === "\\")
      fail("core_bound");
  }
  return text;
}

function originValue(value: unknown): string {
  const text = textUnits(value, 500, 1);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    fail("core_bound");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") fail("core_bound");
  if (url.username !== "" || url.password !== "") fail("core_bound");
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "")
    fail("core_bound");
  if (url.origin !== text) fail("core_bound");
  return text;
}

function timezoneValue(value: unknown): string {
  const text = textPoints(value, 100, 1);
  if (text.startsWith("+") || text.startsWith("-")) fail("core_bound");
  try {
    Intl.DateTimeFormat("en-US", { timeZone: text });
  } catch {
    fail("core_bound");
  }
  return text;
}

function engagementText(value: unknown, maxPoints: number): string {
  if (typeof value !== "string" || hasNul(value)) fail("core_bound");
  const normalized = value.normalize("NFC");
  if (!normalized.trim() || codePoints(normalized) > maxPoints)
    fail("core_bound");
  return normalized;
}

function engagement(value: unknown): SiteEngagement {
  const root = exact(value, ["starters", "invitation"]);
  if (!Array.isArray(root.starters) || root.starters.length > 3)
    fail("core_bound");
  const starters = root.starters.map((item) => {
    const row = exact(item, ["label", "text"]);
    return {
      label: engagementText(row.label, 60),
      text: engagementText(row.text, 8000),
    };
  });
  if (root.invitation === null) return { starters, invitation: null };
  const rule = exact(root.invitation, [
    "enabled",
    "path_prefix",
    "delay_seconds",
    "text",
  ]);
  if (typeof rule.enabled !== "boolean") fail("core_type");
  if (typeof rule.path_prefix !== "string") fail("core_bound");
  if (
    rule.path_prefix.length > 2048 ||
    !rule.path_prefix.startsWith("/") ||
    rule.path_prefix.startsWith("//") ||
    /[?#\\]/.test(rule.path_prefix)
  )
    fail("core_bound");
  for (const char of rule.path_prefix) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) fail("core_bound");
  }
  const delay = rule.delay_seconds;
  if (
    typeof delay !== "number" ||
    !Number.isInteger(delay) ||
    delay < 15 ||
    delay > 120
  )
    fail("core_bound");
  return {
    starters,
    invitation: {
      enabled: rule.enabled,
      path_prefix: rule.path_prefix,
      delay_seconds: delay,
      text: engagementText(rule.text, 240),
    },
  };
}

function nullableEngagement(value: unknown): SiteEngagement | null {
  if (value === null) return null;
  return engagement(value);
}

function settingsFromExact(value: unknown): SiteSettings {
  if (!isRecord(value)) fail("core_type");
  const allowed = new Set<string>(SETTINGS_KEYS);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail("core_unknown_field");
  }
  return readSettings(value);
}

function readSettings(value: Record<string, unknown>): SiteSettings {
  const out: {
    color?: string;
    title?: string;
    greeting?: string;
    offline_text?: string;
    position?: "left" | "right";
    fallback_contact?: string;
    collect_page_url?: boolean;
  } = {};
  if (Object.hasOwn(value, "color")) {
    const color = textUnits(value.color, 7, 7);
    if (!COLOR_RE.test(color)) fail("core_bound");
    out.color = color;
  }
  if (Object.hasOwn(value, "title")) out.title = textPoints(value.title, 80);
  if (Object.hasOwn(value, "greeting"))
    out.greeting = textPoints(value.greeting, 500);
  if (Object.hasOwn(value, "offline_text"))
    out.offline_text = textPoints(value.offline_text, 500);
  if (Object.hasOwn(value, "position"))
    out.position = enumValue(value.position, ["left", "right"] as const);
  if (Object.hasOwn(value, "fallback_contact"))
    out.fallback_contact = textPoints(value.fallback_contact, 300);
  if (Object.hasOwn(value, "collect_page_url")) {
    if (typeof value.collect_page_url !== "boolean") fail("core_type");
    out.collect_page_url = value.collect_page_url;
  }
  return out;
}

function exportSettings(value: unknown): SiteSettings {
  if (!isRecord(value)) fail("core_type");
  const picked: Record<string, unknown> = {};
  for (const key of SETTINGS_KEYS) {
    if (Object.hasOwn(value, key)) picked[key] = value[key];
  }
  return readSettings(picked);
}

function mimeValue(value: unknown): string {
  const text = textUnits(value, 127, 1);
  if (!MIME_RE.test(text)) fail("core_bound");
  return text;
}

function hashValue(value: unknown): string {
  if (typeof value !== "string" || !HASH_RE.test(value)) fail("core_hash");
  return value;
}

function messageBoundState(value: unknown): void {
  if (value !== "ready" && value !== "attached") fail("core_refused");
}

function retentionPolicy(
  days: number,
  pending: number | null,
  deleteAfter: string | null,
): void {
  if ((pending === null) !== (deleteAfter === null)) fail("core_bound");
  if (pending !== null && pending >= days) fail("core_bound");
}

function projectWorkspace(row: Record<string, unknown>): WorkspaceRow {
  const retentionDays = exportPgInt(
    read(row, "retention_days"),
    RETENTION_DAYS_MIN,
    RETENTION_DAYS_MAX,
  );
  const pending =
    read(row, "pending_retention_days") === null
      ? null
      : exportPgInt(
          read(row, "pending_retention_days"),
          RETENTION_DAYS_MIN,
          RETENTION_DAYS_MAX,
        );
  const deleteAfter = exportNullableTimestamp(
    read(row, "retention_delete_after"),
  );
  retentionPolicy(retentionDays, pending, deleteAfter);
  return {
    id: uuid(read(row, "id")),
    name: textPoints(read(row, "name"), UNBOUNDED_TEXT, 0),
    retention_days: retentionDays,
    pending_retention_days: pending,
    retention_delete_after: deleteAfter,
    created_at: exportTimestamp(read(row, "created_at")),
    updated_at: exportTimestamp(read(row, "updated_at")),
  };
}

function parseWorkspace(value: unknown, workspaceId: string): WorkspaceRow {
  const row = exact(value, WORKSPACE_KEYS);
  const retentionDays = pgInt(
    row.retention_days,
    RETENTION_DAYS_MIN,
    RETENTION_DAYS_MAX,
  );
  const pending =
    row.pending_retention_days === null
      ? null
      : pgInt(
          row.pending_retention_days,
          RETENTION_DAYS_MIN,
          RETENTION_DAYS_MAX,
        );
  const deleteAfter = nullableTimestamp(row.retention_delete_after);
  retentionPolicy(retentionDays, pending, deleteAfter);
  const parsed: WorkspaceRow = {
    id: uuid(row.id),
    name: textPoints(row.name, UNBOUNDED_TEXT, 0),
    retention_days: retentionDays,
    pending_retention_days: pending,
    retention_delete_after: deleteAfter,
    created_at: timestamp(row.created_at),
    updated_at: timestamp(row.updated_at),
  };
  requireWorkspace(parsed.id, workspaceId);
  return parsed;
}

function projectSite(
  row: Record<string, unknown>,
  context: CoreExportContext,
): SiteRow {
  const engagementValue =
    context.siteEngagement === undefined
      ? null
      : nullableEngagement(context.siteEngagement);
  return {
    id: uuid(read(row, "id")),
    workspace_id: uuid(read(row, "workspace_id")),
    name: textPoints(read(row, "name"), 120, 1),
    default_locale: enumValue(read(row, "default_locale"), [
      "en",
      "ru",
    ] as const),
    timezone: timezoneValue(read(row, "timezone")),
    settings: exportSettings(read(row, "settings")),
    engagement: engagementValue,
    created_at: exportTimestamp(read(row, "created_at")),
    updated_at: exportTimestamp(read(row, "updated_at")),
  };
}

function parseSite(
  value: unknown,
  workspaceId: string,
  sites: Set<string>,
): SiteRow {
  const row = exact(value, SITE_KEYS);
  const parsed: SiteRow = {
    id: uuid(row.id),
    workspace_id: uuid(row.workspace_id),
    name: textPoints(row.name, 120, 1),
    default_locale: enumValue(row.default_locale, ["en", "ru"] as const),
    timezone: timezoneValue(row.timezone),
    settings: settingsFromExact(row.settings),
    engagement: nullableEngagement(row.engagement),
    created_at: timestamp(row.created_at),
    updated_at: timestamp(row.updated_at),
  };
  requireWorkspace(parsed.workspace_id, workspaceId);
  requireSite(parsed.id, sites);
  return parsed;
}

function projectOrigin(row: Record<string, unknown>): SiteOriginRow {
  return {
    id: uuid(read(row, "id")),
    workspace_id: uuid(read(row, "workspace_id")),
    site_id: uuid(read(row, "site_id")),
    origin: originValue(read(row, "origin")),
    created_at: exportTimestamp(read(row, "created_at")),
    updated_at: exportTimestamp(read(row, "updated_at")),
  };
}

function parseOrigin(
  value: unknown,
  workspaceId: string,
  sites: Set<string>,
): SiteOriginRow {
  const row = exact(value, ORIGIN_KEYS);
  const parsed: SiteOriginRow = {
    id: uuid(row.id),
    workspace_id: uuid(row.workspace_id),
    site_id: uuid(row.site_id),
    origin: originValue(row.origin),
    created_at: timestamp(row.created_at),
    updated_at: timestamp(row.updated_at),
  };
  requireWorkspace(parsed.workspace_id, workspaceId);
  requireSite(parsed.site_id, sites);
  return parsed;
}

function projectVisitor(row: Record<string, unknown>): VisitorRow {
  if (Object.hasOwn(row, "deleted_at") && row.deleted_at !== null)
    fail("core_refused");
  return {
    id: uuid(read(row, "id")),
    workspace_id: uuid(read(row, "workspace_id")),
    site_id: uuid(read(row, "site_id")),
    external_user_id: nullableTextPoints(
      read(row, "external_user_id"),
      UNBOUNDED_TEXT,
    ),
    blocked_at: exportNullableTimestamp(read(row, "blocked_at")),
    created_at: exportTimestamp(read(row, "created_at")),
    updated_at: exportTimestamp(read(row, "updated_at")),
  };
}

function parseVisitor(
  value: unknown,
  workspaceId: string,
  sites: Set<string>,
): VisitorRow {
  const row = exact(value, VISITOR_KEYS);
  const parsed: VisitorRow = {
    id: uuid(row.id),
    workspace_id: uuid(row.workspace_id),
    site_id: uuid(row.site_id),
    external_user_id: nullableTextPoints(row.external_user_id, UNBOUNDED_TEXT),
    blocked_at: nullableTimestamp(row.blocked_at),
    created_at: timestamp(row.created_at),
    updated_at: timestamp(row.updated_at),
  };
  requireWorkspace(parsed.workspace_id, workspaceId);
  requireSite(parsed.site_id, sites);
  return parsed;
}

function projectContact(row: Record<string, unknown>): ContactRow {
  return {
    id: uuid(read(row, "id")),
    workspace_id: uuid(read(row, "workspace_id")),
    site_id: uuid(read(row, "site_id")),
    visitor_id: uuid(read(row, "visitor_id")),
    display_name: nullableTextPoints(read(row, "display_name"), UNBOUNDED_TEXT),
    email: nullableTextPoints(read(row, "email"), UNBOUNDED_TEXT),
    phone: nullableTextPoints(read(row, "phone"), UNBOUNDED_TEXT),
    created_at: exportTimestamp(read(row, "created_at")),
    updated_at: exportTimestamp(read(row, "updated_at")),
  };
}

function parseContact(
  value: unknown,
  workspaceId: string,
  sites: Set<string>,
): ContactRow {
  const row = exact(value, CONTACT_KEYS);
  const parsed: ContactRow = {
    id: uuid(row.id),
    workspace_id: uuid(row.workspace_id),
    site_id: uuid(row.site_id),
    visitor_id: uuid(row.visitor_id),
    display_name: nullableTextPoints(row.display_name, UNBOUNDED_TEXT),
    email: nullableTextPoints(row.email, UNBOUNDED_TEXT),
    phone: nullableTextPoints(row.phone, UNBOUNDED_TEXT),
    created_at: timestamp(row.created_at),
    updated_at: timestamp(row.updated_at),
  };
  requireWorkspace(parsed.workspace_id, workspaceId);
  requireSite(parsed.site_id, sites);
  return parsed;
}

function conversationSeqs(
  nextSeq: string,
  lastPublic: string,
  floor: string,
  publicFloor: string,
): void {
  const next = BigInt(nextSeq);
  const last = BigInt(lastPublic);
  const retained = BigInt(floor);
  const publicRetained = BigInt(publicFloor);
  if (next < 1n) fail("core_decimal");
  if (retained >= next) fail("core_bound");
  if (publicRetained > last) fail("core_bound");
}

function projectConversation(row: Record<string, unknown>): ConversationRow {
  const nextSeq = exportDecimal(read(row, "next_seq"), 1n, PG_BIGINT_MAX);
  const lastPublic = exportDecimal(
    read(row, "last_public_seq"),
    0n,
    PG_BIGINT_MAX,
  );
  const floor = exportDecimal(read(row, "retention_floor"), 0n, PG_BIGINT_MAX);
  const publicFloor = exportDecimal(
    read(row, "public_retention_floor"),
    0n,
    PG_BIGINT_MAX,
  );
  conversationSeqs(nextSeq, lastPublic, floor, publicFloor);
  return {
    id: uuid(read(row, "id")),
    workspace_id: uuid(read(row, "workspace_id")),
    site_id: uuid(read(row, "site_id")),
    visitor_id: uuid(read(row, "visitor_id")),
    previous_id: nullableUuid(read(row, "previous_id")),
    status: enumValue(read(row, "status"), [
      "open",
      "pending",
      "resolved",
      "spam",
    ] as const),
    resolution_no: exportPgInt(read(row, "resolution_no"), 0, PG_INT_MAX),
    next_seq: nextSeq,
    last_public_seq: lastPublic,
    retention_floor: floor,
    public_retention_floor: publicFloor,
    visibility_epoch: exportPgInt(read(row, "visibility_epoch"), 0, PG_INT_MAX),
    historical_assignee_id: nullableUuid(read(row, "assignee_id")),
    opened_at: exportTimestamp(read(row, "opened_at")),
    resolved_at: exportNullableTimestamp(read(row, "resolved_at")),
    created_at: exportTimestamp(read(row, "created_at")),
    updated_at: exportTimestamp(read(row, "updated_at")),
  };
}

function parseConversation(
  value: unknown,
  workspaceId: string,
  sites: Set<string>,
): ConversationRow {
  const row = exact(value, CONVERSATION_KEYS);
  const nextSeq = decimal(row.next_seq, 1n, PG_BIGINT_MAX);
  const lastPublic = decimal(row.last_public_seq, 0n, PG_BIGINT_MAX);
  const floor = decimal(row.retention_floor, 0n, PG_BIGINT_MAX);
  const publicFloor = decimal(row.public_retention_floor, 0n, PG_BIGINT_MAX);
  conversationSeqs(nextSeq, lastPublic, floor, publicFloor);
  const parsed: ConversationRow = {
    id: uuid(row.id),
    workspace_id: uuid(row.workspace_id),
    site_id: uuid(row.site_id),
    visitor_id: uuid(row.visitor_id),
    previous_id: nullableUuid(row.previous_id),
    status: enumValue(row.status, [
      "open",
      "pending",
      "resolved",
      "spam",
    ] as const),
    resolution_no: pgInt(row.resolution_no, 0, PG_INT_MAX),
    next_seq: nextSeq,
    last_public_seq: lastPublic,
    retention_floor: floor,
    public_retention_floor: publicFloor,
    visibility_epoch: pgInt(row.visibility_epoch, 0, PG_INT_MAX),
    historical_assignee_id: nullableUuid(row.historical_assignee_id),
    opened_at: timestamp(row.opened_at),
    resolved_at: nullableTimestamp(row.resolved_at),
    created_at: timestamp(row.created_at),
    updated_at: timestamp(row.updated_at),
  };
  requireWorkspace(parsed.workspace_id, workspaceId);
  requireSite(parsed.site_id, sites);
  return parsed;
}

function projectMessage(row: Record<string, unknown>): MessageRow {
  const visibility = enumValue(read(row, "visibility"), [
    "public",
    "private",
  ] as const);
  const publicSeq =
    read(row, "public_seq") === null
      ? null
      : exportDecimal(read(row, "public_seq"), 1n, PG_BIGINT_MAX);
  return {
    id: uuid(read(row, "id")),
    workspace_id: uuid(read(row, "workspace_id")),
    site_id: uuid(read(row, "site_id")),
    conversation_id: uuid(read(row, "conversation_id")),
    seq: exportDecimal(read(row, "seq"), 1n, PG_BIGINT_MAX),
    public_seq: publicSeq,
    sender_kind: enumValue(read(row, "sender_kind"), [
      "visitor",
      "agent",
      "ai",
    ] as const),
    sender_id: nullableUuid(read(row, "sender_id")),
    visibility,
    body: textPoints(read(row, "body"), 8000, 0),
    created_at: exportTimestamp(read(row, "created_at")),
  };
}

function parseMessage(
  value: unknown,
  workspaceId: string,
  sites: Set<string>,
): MessageRow {
  const row = exact(value, MESSAGE_KEYS);
  const parsed: MessageRow = {
    id: uuid(row.id),
    workspace_id: uuid(row.workspace_id),
    site_id: uuid(row.site_id),
    conversation_id: uuid(row.conversation_id),
    seq: decimal(row.seq, 1n, PG_BIGINT_MAX),
    public_seq:
      row.public_seq === null
        ? null
        : decimal(row.public_seq, 1n, PG_BIGINT_MAX),
    sender_kind: enumValue(row.sender_kind, [
      "visitor",
      "agent",
      "ai",
    ] as const),
    sender_id: nullableUuid(row.sender_id),
    visibility: enumValue(row.visibility, ["public", "private"] as const),
    body: textPoints(row.body, 8000, 0),
    created_at: timestamp(row.created_at),
  };
  requireWorkspace(parsed.workspace_id, workspaceId);
  requireSite(parsed.site_id, sites);
  return parsed;
}

function projectAttachment(row: Record<string, unknown>): AttachmentRow {
  messageBoundState(read(row, "state"));
  const messageId = read(row, "message_id");
  const conversationId = read(row, "conversation_id");
  if (messageId === null || conversationId === null) fail("core_refused");
  const ordinal = read(row, "ordinal");
  if (ordinal === null) fail("core_refused");
  return {
    id: uuid(read(row, "id")),
    workspace_id: uuid(read(row, "workspace_id")),
    site_id: uuid(read(row, "site_id")),
    visitor_id: uuid(read(row, "visitor_id")),
    conversation_id: uuid(conversationId),
    message_id: uuid(messageId),
    ordinal: exportPgInt(ordinal, 0, 2),
    mime: mimeValue(read(row, "mime")),
    filename: boundedPlain(read(row, "filename"), FILENAME_POINTS),
    byte_size: exportPgInt(read(row, "byte_size"), 0, ATTACHMENT_BYTES_MAX),
    width:
      read(row, "width") === null
        ? null
        : exportPgInt(read(row, "width"), 0, PG_INT_MAX),
    height:
      read(row, "height") === null
        ? null
        : exportPgInt(read(row, "height"), 0, PG_INT_MAX),
    sha256: hashValue(read(row, "sha256")),
    created_at: exportTimestamp(read(row, "created_at")),
    updated_at: exportTimestamp(read(row, "updated_at")),
  };
}

function parseAttachment(
  value: unknown,
  workspaceId: string,
  sites: Set<string>,
): AttachmentRow {
  const row = exact(value, ATTACHMENT_KEYS);
  const parsed: AttachmentRow = {
    id: uuid(row.id),
    workspace_id: uuid(row.workspace_id),
    site_id: uuid(row.site_id),
    visitor_id: uuid(row.visitor_id),
    conversation_id: uuid(row.conversation_id),
    message_id: uuid(row.message_id),
    ordinal: pgInt(row.ordinal, 0, 2),
    mime: mimeValue(row.mime),
    filename: boundedPlain(row.filename, FILENAME_POINTS),
    byte_size: pgInt(row.byte_size, 0, ATTACHMENT_BYTES_MAX),
    width: row.width === null ? null : pgInt(row.width, 0, PG_INT_MAX),
    height: row.height === null ? null : pgInt(row.height, 0, PG_INT_MAX),
    sha256: hashValue(row.sha256),
    created_at: timestamp(row.created_at),
    updated_at: timestamp(row.updated_at),
  };
  requireWorkspace(parsed.workspace_id, workspaceId);
  requireSite(parsed.site_id, sites);
  return parsed;
}

export function projectCoreRow<E extends CoreEntityName>(
  entity: E,
  actualDbRow: unknown,
  context: CoreExportContext,
): CoreRowMap[E] {
  if (!(CORE_ENTITY_NAMES as readonly string[]).includes(entity))
    fail("core_entity");
  const scope = scopeOf(context);
  const row = dbRecord(actualDbRow);
  switch (entity) {
    case "workspace": {
      const parsed = projectWorkspace(row);
      requireWorkspace(parsed.id, scope.workspaceId);
      return parsed as CoreRowMap[E];
    }
    case "sites": {
      const parsed = projectSite(row, context);
      requireWorkspace(parsed.workspace_id, scope.workspaceId);
      requireSite(parsed.id, scope.sites);
      return parsed as CoreRowMap[E];
    }
    case "site_origins": {
      const parsed = projectOrigin(row);
      requireWorkspace(parsed.workspace_id, scope.workspaceId);
      requireSite(parsed.site_id, scope.sites);
      return parsed as CoreRowMap[E];
    }
    case "visitors": {
      const parsed = projectVisitor(row);
      requireWorkspace(parsed.workspace_id, scope.workspaceId);
      requireSite(parsed.site_id, scope.sites);
      return parsed as CoreRowMap[E];
    }
    case "contacts": {
      const parsed = projectContact(row);
      requireWorkspace(parsed.workspace_id, scope.workspaceId);
      requireSite(parsed.site_id, scope.sites);
      return parsed as CoreRowMap[E];
    }
    case "conversations": {
      const parsed = projectConversation(row);
      requireWorkspace(parsed.workspace_id, scope.workspaceId);
      requireSite(parsed.site_id, scope.sites);
      return parsed as CoreRowMap[E];
    }
    case "messages": {
      const parsed = projectMessage(row);
      requireWorkspace(parsed.workspace_id, scope.workspaceId);
      requireSite(parsed.site_id, scope.sites);
      return parsed as CoreRowMap[E];
    }
    case "attachments": {
      const parsed = projectAttachment(row);
      requireWorkspace(parsed.workspace_id, scope.workspaceId);
      requireSite(parsed.site_id, scope.sites);
      return parsed as CoreRowMap[E];
    }
    default:
      fail("core_entity");
  }
}

export function parseCoreRow<E extends CoreEntityName>(
  entity: E,
  value: unknown,
  scope: CoreSourceScope,
): CoreRowMap[E] {
  if (!(CORE_ENTITY_NAMES as readonly string[]).includes(entity))
    fail("core_entity");
  const checked = scopeOf(scope);
  switch (entity) {
    case "workspace":
      return parseWorkspace(value, checked.workspaceId) as CoreRowMap[E];
    case "sites":
      return parseSite(
        value,
        checked.workspaceId,
        checked.sites,
      ) as CoreRowMap[E];
    case "site_origins":
      return parseOrigin(
        value,
        checked.workspaceId,
        checked.sites,
      ) as CoreRowMap[E];
    case "visitors":
      return parseVisitor(
        value,
        checked.workspaceId,
        checked.sites,
      ) as CoreRowMap[E];
    case "contacts":
      return parseContact(
        value,
        checked.workspaceId,
        checked.sites,
      ) as CoreRowMap[E];
    case "conversations":
      return parseConversation(
        value,
        checked.workspaceId,
        checked.sites,
      ) as CoreRowMap[E];
    case "messages":
      return parseMessage(
        value,
        checked.workspaceId,
        checked.sites,
      ) as CoreRowMap[E];
    case "attachments":
      return parseAttachment(
        value,
        checked.workspaceId,
        checked.sites,
      ) as CoreRowMap[E];
    default:
      fail("core_entity");
  }
}
