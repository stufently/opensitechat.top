/**
 * Draft archive v1 types. journal_head, ledger_id, and origin_id are untrusted
 * claims. Nothing here authenticates retirement or a trusted handoff.
 *
 * Allowed entry names, exact set:
 * - manifest.json
 * - entities/<EntityName>.ndjson
 * - files/<64 lowercase hex>
 *
 * EntityName: workspace, sites, site_origins, visitors, contacts, conversations,
 * messages, conversation_events, attachments, historical_actors, invitation_intents,
 * tags, conversation_tags, canned_replies, knowledge_sources,
 * knowledge_source_versions, knowledge_chunks, business_schedules, service_cycles,
 * csat_ratings, ai_confirmed_resolutions, audit_events.
 *
 * Composite primary keys (source_ids omitted): conversation_tags,
 * business_schedules, csat_ratings, ai_confirmed_resolutions.
 */

export const ENTITY_NAMES = [
  "workspace",
  "sites",
  "site_origins",
  "visitors",
  "contacts",
  "conversations",
  "messages",
  "conversation_events",
  "attachments",
  "historical_actors",
  "invitation_intents",
  "tags",
  "conversation_tags",
  "canned_replies",
  "knowledge_sources",
  "knowledge_source_versions",
  "knowledge_chunks",
  "business_schedules",
  "service_cycles",
  "csat_ratings",
  "ai_confirmed_resolutions",
  "audit_events",
] as const;

export type EntityName = (typeof ENTITY_NAMES)[number];

/** Tables whose primary key is not a single UUID. source_ids must be omitted. */
export const COMPOSITE_ENTITY_NAMES = [
  "conversation_tags",
  "business_schedules",
  "csat_ratings",
  "ai_confirmed_resolutions",
] as const satisfies readonly EntityName[];

export type CompositeEntityName = (typeof COMPOSITE_ENTITY_NAMES)[number];

export const UUID_ENTITY_NAMES = ENTITY_NAMES.filter(
  (name): name is Exclude<EntityName, CompositeEntityName> =>
    !(COMPOSITE_ENTITY_NAMES as readonly string[]).includes(name),
);

/** Closed dropped_metadata tokens. Presence is not a trust or completeness proof. */
export const DROPPED_METADATA = [
  "accounts",
  "ai_jobs",
  "ai_provenance",
  "ai_results",
  "api_credentials",
  "auth_proofs",
  "auth_users",
  "dedup",
  "domain_verification",
  "identity_signing_keys",
  "nonces",
  "notification_jobs",
  "passwords",
  "provider_credentials",
  "push_credentials",
  "queue_payloads",
  "read_state",
  "runtime_leases",
  "sessions",
  "setup_secrets",
  "site_public_keys",
  "technical_accounting",
  "telegram_credentials",
  "token_hashes",
  "tokens",
  "totp",
  "typing_state",
  "visitor_sessions",
  "webhook_credentials",
] as const;

export type DroppedMetadata = (typeof DROPPED_METADATA)[number];

export const SCHEMA_VERSION_V1 = "1.0" as const;
export const ARCHIVE_FORMAT = "opensitechat.workspace" as const;

export const PRODUCTION_LIMITS = Object.freeze({
  maxEntries: 100_000,
  maxExpandedBytes: 10n * 1024n * 1024n * 1024n,
  maxManifestBytes: 64n * 1024n * 1024n,
  maxNameBytes: 160,
  maxRatio: 100n,
  maxNdjsonLineBytes: 1024 * 1024,
  maxCursorDigits: 20,
});

export type ProductionLimits = typeof PRODUCTION_LIMITS;

export const ArchiveErrorCodes = {
  manifest_type: "manifest_type",
  manifest_unknown_field: "manifest_unknown_field",
  manifest_format: "manifest_format",
  manifest_schema_version: "manifest_schema_version",
  manifest_uuid: "manifest_uuid",
  manifest_timestamp: "manifest_timestamp",
  manifest_hash: "manifest_hash",
  manifest_decimal: "manifest_decimal",
  manifest_count: "manifest_count",
  manifest_duplicate: "manifest_duplicate",
  manifest_entity_path: "manifest_entity_path",
  manifest_scope: "manifest_scope",
  manifest_workspace: "manifest_workspace",
  manifest_source_ids: "manifest_source_ids",
  manifest_bytes_limit: "manifest_bytes_limit",
  manifest_media_type: "manifest_media_type",
  manifest_app_version: "manifest_app_version",
  manifest_dropped: "manifest_dropped",
  manifest_cursor: "manifest_cursor",
  entry_unknown_field: "entry_unknown_field",
  entry_name: "entry_name",
  entry_directory: "entry_directory",
  entry_duplicate: "entry_duplicate",
  entry_symlink: "entry_symlink",
  entry_special: "entry_special",
  entry_encrypted: "entry_encrypted",
  entry_method: "entry_method",
  entry_unsafe_integer: "entry_unsafe_integer",
  entry_bounds: "entry_bounds",
  entry_overlap: "entry_overlap",
  entry_ratio: "entry_ratio",
  entry_budget: "entry_budget",
  entry_manifest: "entry_manifest",
  entry_manifest_size: "entry_manifest_size",
  entry_count: "entry_count",
  entry_size_mismatch: "entry_size_mismatch",
  entry_crc_mismatch: "entry_crc_mismatch",
  entry_hash_mismatch: "entry_hash_mismatch",
  stream_utf8: "stream_utf8",
  stream_bom: "stream_bom",
  stream_line: "stream_line",
  stream_blank: "stream_blank",
  stream_newline: "stream_newline",
  stream_json: "stream_json",
  stream_type: "stream_type",
  stream_budget: "stream_budget",
  stream_cancelled: "stream_cancelled",
  stream_checksum_state: "stream_checksum_state",
} as const;

export type ArchiveErrorCode =
  (typeof ArchiveErrorCodes)[keyof typeof ArchiveErrorCodes];

/** Safe code only. message is the code. No payload, path body, or abort reason. */
export class ArchiveFormatError extends Error {
  readonly code: ArchiveErrorCode;
  constructor(code: ArchiveErrorCode) {
    super(code);
    this.name = "ArchiveFormatError";
    this.code = code;
  }
}

export interface JournalHeadClaim {
  readonly cursor: string;
  readonly digest: string;
}

export interface ArchiveSourceClaim {
  readonly workspace_id: string;
  readonly origin_id: string;
  readonly ledger_id: string;
  readonly snapshot_at: string;
  readonly journal_head: JournalHeadClaim;
}

export interface ManifestEntity {
  readonly name: EntityName;
  readonly path: string;
  readonly count: number;
  readonly bytes: string;
  readonly sha256: string;
}

export interface ManifestFile {
  readonly sha256: string;
  readonly bytes: string;
  readonly media_type: string;
}

export interface ManifestV1 {
  readonly format: typeof ARCHIVE_FORMAT;
  readonly schema_version: typeof SCHEMA_VERSION_V1;
  readonly archive_id: string;
  readonly created_at: string;
  readonly source_app_version: string;
  readonly source: ArchiveSourceClaim;
  readonly scope: { readonly site_ids: readonly string[] };
  readonly source_ids: Partial<Record<EntityName, readonly string[]>>;
  readonly entities: readonly ManifestEntity[];
  readonly files: readonly ManifestFile[];
  readonly dropped_metadata: readonly DroppedMetadata[];
}

/** Central-directory metadata supplied by a future pinned ZIP adapter. Not a ZIP parser. */
export interface CentralEntryMeta {
  name: string;
  compressedBytes: number | bigint;
  expandedBytes: number | bigint;
  compressionMethod: number;
  flags: number;
  externalFileAttributes: number;
  localHeaderOffset: number | bigint;
  dataStart: number | bigint;
  dataEnd: number | bigint;
  crc32: number;
}

export interface PlannedEntry {
  readonly name: string;
  readonly kind: "manifest" | "entity" | "file";
  readonly entity?: EntityName;
  readonly fileSha256?: string;
  readonly compressionMethod: 0 | 8;
  readonly compressedBytes: bigint;
  readonly expandedBytes: bigint;
  readonly crc32: number;
  readonly localHeaderOffset: bigint;
  readonly dataStart: bigint;
  readonly dataEnd: bigint;
}

export interface LimitOverrides {
  maxEntries?: number;
  maxExpandedBytes?: bigint;
  maxManifestBytes?: bigint;
  maxNameBytes?: number;
  maxRatio?: bigint;
}

export interface MeasuredEntry {
  compressedBytes: bigint;
  expandedBytes: bigint;
  crc32: number;
  sha256: string;
}
