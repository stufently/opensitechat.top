import {
  ARCHIVE_FORMAT,
  ArchiveFormatError,
  COMPOSITE_ENTITY_NAMES,
  DROPPED_METADATA,
  ENTITY_NAMES,
  PRODUCTION_LIMITS,
  SCHEMA_VERSION_V1,
  type CompositeEntityName,
  type DroppedMetadata,
  type EntityName,
  type ManifestEntity,
  type ManifestFile,
  type ManifestV1,
  type PlannedEntry,
} from "./archive-types.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const DECIMAL_RE = /^(0|[1-9][0-9]*)$/;
const TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;
const APP_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;
const MEDIA_RE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;

const ENTITY_SET = new Set<string>(ENTITY_NAMES);
const COMPOSITE_SET = new Set<string>(COMPOSITE_ENTITY_NAMES);
const DROPPED_SET = new Set<string>(DROPPED_METADATA);

const TOP_KEYS = [
  "format",
  "schema_version",
  "archive_id",
  "created_at",
  "source_app_version",
  "source",
  "scope",
  "source_ids",
  "entities",
  "files",
  "dropped_metadata",
] as const;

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

function ownKeys(value: Record<string, unknown>): string[] {
  return Object.keys(value);
}

function expectKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): void {
  const keys = ownKeys(value);
  const allow = new Set(allowed);
  for (const key of keys) {
    if (!allow.has(key)) fail("manifest_unknown_field");
  }
  for (const key of allowed) {
    if (!Object.hasOwn(value, key)) fail("manifest_type");
  }
}

function uuid(value: unknown): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) fail("manifest_uuid");
  return value;
}

function hash(value: unknown): string {
  if (typeof value !== "string" || !HASH_RE.test(value)) fail("manifest_hash");
  return value;
}

function timestamp(value: unknown): string {
  if (typeof value !== "string") fail("manifest_timestamp");
  const match = TS_RE.exec(value);
  if (!match) fail("manifest_timestamp");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7];
  if (
    year > 9999 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    (fraction !== undefined && (fraction.length < 1 || fraction.length > 6))
  ) {
    fail("manifest_timestamp");
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    fail("manifest_timestamp");
  }
  return value;
}

function decimal(value: unknown, max?: bigint): string {
  if (typeof value !== "string" || !DECIMAL_RE.test(value))
    fail("manifest_decimal");
  if (value.length > 20) fail("manifest_decimal");
  const parsed = BigInt(value);
  if (max !== undefined && parsed > max) fail("manifest_bytes_limit");
  return value;
}

function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    fail("manifest_count");
  return value;
}

function uniqueUuids(
  values: unknown,
  code: "manifest_uuid" | "manifest_scope" | "manifest_source_ids",
): string[] {
  if (!Array.isArray(values)) fail(code);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    const id = code === "manifest_uuid" ? uuid(item) : uuid(item);
    if (seen.has(id)) fail("manifest_duplicate");
    seen.add(id);
    out.push(id);
  }
  return out;
}

function sameMembers(
  left: readonly string[],
  right: readonly string[],
): boolean {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  if (rightSet.size !== right.length) return false;
  return left.every((item) => rightSet.has(item));
}

function parseSource(value: unknown): ManifestV1["source"] {
  if (!isRecord(value)) fail("manifest_type");
  expectKeys(value, [
    "workspace_id",
    "origin_id",
    "ledger_id",
    "snapshot_at",
    "journal_head",
  ]);
  const head = value.journal_head;
  if (!isRecord(head)) fail("manifest_type");
  expectKeys(head, ["cursor", "digest"]);
  if (typeof head.cursor !== "string" || !DECIMAL_RE.test(head.cursor))
    fail("manifest_cursor");
  if (head.cursor.length > PRODUCTION_LIMITS.maxCursorDigits)
    fail("manifest_cursor");
  return Object.freeze({
    workspace_id: uuid(value.workspace_id),
    origin_id: uuid(value.origin_id),
    ledger_id: uuid(value.ledger_id),
    snapshot_at: timestamp(value.snapshot_at),
    journal_head: Object.freeze({
      cursor: head.cursor,
      digest: hash(head.digest),
    }),
  });
}

function parseEntity(value: unknown): ManifestEntity {
  if (!isRecord(value)) fail("manifest_type");
  expectKeys(value, ["name", "path", "count", "bytes", "sha256"]);
  if (typeof value.name !== "string" || !ENTITY_SET.has(value.name))
    fail("manifest_entity_path");
  const name = value.name as EntityName;
  const path = `entities/${name}.ndjson`;
  if (value.path !== path) fail("manifest_entity_path");
  return Object.freeze({
    name,
    path,
    count: count(value.count),
    bytes: decimal(value.bytes, PRODUCTION_LIMITS.maxExpandedBytes),
    sha256: hash(value.sha256),
  });
}

function parseFile(value: unknown): ManifestFile {
  if (!isRecord(value)) fail("manifest_type");
  expectKeys(value, ["sha256", "bytes", "media_type"]);
  if (typeof value.media_type !== "string" || !MEDIA_RE.test(value.media_type))
    fail("manifest_media_type");
  return Object.freeze({
    sha256: hash(value.sha256),
    bytes: decimal(value.bytes, PRODUCTION_LIMITS.maxExpandedBytes),
    media_type: value.media_type,
  });
}

function parseSourceIds(
  value: unknown,
  entities: readonly ManifestEntity[],
  workspaceId: string,
  siteIds: readonly string[],
): ManifestV1["source_ids"] {
  if (!isRecord(value)) fail("manifest_type");
  const entityByName = new Map(entities.map((entity) => [entity.name, entity]));
  for (const key of ownKeys(value)) {
    if (!ENTITY_SET.has(key)) fail("manifest_unknown_field");
    if (COMPOSITE_SET.has(key)) fail("manifest_source_ids");
    if (!entityByName.has(key as EntityName)) fail("manifest_source_ids");
  }
  const out: Partial<Record<EntityName, readonly string[]>> = {};
  for (const entity of entities) {
    if (COMPOSITE_SET.has(entity.name)) continue;
    if (!Object.hasOwn(value, entity.name)) fail("manifest_source_ids");
    const ids = uniqueUuids(value[entity.name], "manifest_source_ids");
    if (ids.length !== entity.count) fail("manifest_source_ids");
    out[entity.name] = Object.freeze(ids);
  }
  const workspaceIds = out.workspace;
  if (
    !workspaceIds ||
    workspaceIds.length !== 1 ||
    workspaceIds[0] !== workspaceId
  ) {
    fail("manifest_workspace");
  }
  const listedSites = out.sites ?? [];
  const sitesEntity = entityByName.get("sites");
  if (siteIds.length === 0) {
    if (sitesEntity && sitesEntity.count !== 0) fail("manifest_scope");
    if (listedSites.length !== 0) fail("manifest_scope");
  } else if (!sitesEntity || !sameMembers(siteIds, listedSites)) {
    fail("manifest_scope");
  }
  return Object.freeze(out);
}

export function validateManifest(input: unknown): ManifestV1 {
  if (!isRecord(input)) fail("manifest_type");
  expectKeys(input, TOP_KEYS);
  if (input.format !== ARCHIVE_FORMAT) fail("manifest_format");
  if (input.schema_version !== SCHEMA_VERSION_V1)
    fail("manifest_schema_version");
  if (
    typeof input.source_app_version !== "string" ||
    !APP_VERSION_RE.test(input.source_app_version)
  ) {
    fail("manifest_app_version");
  }
  if (!isRecord(input.scope)) fail("manifest_type");
  expectKeys(input.scope, ["site_ids"]);
  const siteIds = uniqueUuids(input.scope.site_ids, "manifest_scope");
  const source = parseSource(input.source);
  if (
    !Array.isArray(input.entities) ||
    !Array.isArray(input.files) ||
    !Array.isArray(input.dropped_metadata)
  ) {
    fail("manifest_type");
  }
  const entities = input.entities.map(parseEntity);
  const names = new Set<string>();
  let declared = 0n;
  let workspaceRows = 0;
  for (const entity of entities) {
    if (names.has(entity.name)) fail("manifest_duplicate");
    names.add(entity.name);
    if (entity.name === "workspace") {
      workspaceRows += 1;
      if (entity.count !== 1) fail("manifest_workspace");
    }
    declared += BigInt(entity.bytes);
  }
  if (workspaceRows !== 1) fail("manifest_workspace");
  const files = input.files.map(parseFile);
  const hashes = new Set<string>();
  for (const file of files) {
    if (hashes.has(file.sha256)) fail("manifest_duplicate");
    hashes.add(file.sha256);
    declared += BigInt(file.bytes);
  }
  if (declared > PRODUCTION_LIMITS.maxExpandedBytes)
    fail("manifest_bytes_limit");
  const dropped: DroppedMetadata[] = [];
  const droppedSeen = new Set<string>();
  for (const item of input.dropped_metadata) {
    if (typeof item !== "string" || !DROPPED_SET.has(item))
      fail("manifest_dropped");
    if (droppedSeen.has(item)) fail("manifest_duplicate");
    droppedSeen.add(item);
    dropped.push(item as DroppedMetadata);
  }
  const sourceIds = parseSourceIds(
    input.source_ids,
    entities,
    source.workspace_id,
    siteIds,
  );
  return Object.freeze({
    format: ARCHIVE_FORMAT,
    schema_version: SCHEMA_VERSION_V1,
    archive_id: uuid(input.archive_id),
    created_at: timestamp(input.created_at),
    source_app_version: input.source_app_version,
    source,
    scope: Object.freeze({ site_ids: Object.freeze(siteIds) }),
    source_ids: sourceIds,
    entities: Object.freeze(entities),
    files: Object.freeze(files),
    dropped_metadata: Object.freeze(dropped),
  });
}

export function assertManifestEntries(
  manifest: ManifestV1,
  entries: readonly PlannedEntry[],
): void {
  const byName = new Map<string, PlannedEntry>();
  for (const entry of entries) {
    if (byName.has(entry.name)) fail("entry_duplicate");
    byName.set(entry.name, entry);
  }
  const manifestEntry = byName.get("manifest.json");
  if (!manifestEntry || manifestEntry.kind !== "manifest")
    fail("entry_manifest");
  const expected = new Set<string>(["manifest.json"]);
  for (const entity of manifest.entities) {
    expected.add(entity.path);
    const got = byName.get(entity.path);
    if (!got || got.kind !== "entity" || got.entity !== entity.name)
      fail("entry_name");
    if (got.expandedBytes !== BigInt(entity.bytes)) fail("entry_size_mismatch");
  }
  for (const file of manifest.files) {
    const path = `files/${file.sha256}`;
    expected.add(path);
    const got = byName.get(path);
    if (!got || got.kind !== "file" || got.fileSha256 !== file.sha256)
      fail("entry_hash_mismatch");
    if (got.expandedBytes !== BigInt(file.bytes)) fail("entry_size_mismatch");
  }
  for (const entry of entries) {
    if (!expected.has(entry.name)) fail("entry_name");
  }
}

/**
 * Compare a measured entity NDJSON body with its manifest row.
 * Returns nothing on success. A matching digest does not promote trust.
 */
export function assertEntityBoundary(
  entity: ManifestEntity,
  actual: {
    readonly bytes: bigint;
    readonly sha256: string;
    readonly count: number;
  },
): void {
  if (typeof actual.bytes !== "bigint" || actual.bytes !== BigInt(entity.bytes))
    fail("entry_size_mismatch");
  if (
    typeof actual.sha256 !== "string" ||
    !HASH_RE.test(actual.sha256) ||
    actual.sha256 !== entity.sha256
  ) {
    fail("entry_hash_mismatch");
  }
  if (
    typeof actual.count !== "number" ||
    !Number.isSafeInteger(actual.count) ||
    actual.count !== entity.count
  ) {
    fail("entry_count");
  }
}

export function entityPath(name: EntityName): string {
  return `entities/${name}.ndjson`;
}

export function isCompositeEntity(name: string): name is CompositeEntityName {
  return COMPOSITE_SET.has(name);
}
