/**
 * Streaming shape check for one owned archive reader.
 * This module does not stage rows, write storage, activate an import,
 * or decide that a source workspace is retired. Manifest source claims stay
 * untrusted until a separate activation authority runs.
 *
 * openArchive has already parsed and verified manifest.json. validateArchive
 * uses reader.manifest and does not open that entry again. It fully reads
 * every other listed entry. The ZIP adapter checks raw hashes, counts, and
 * CRC while those streams are consumed.
 *
 * The caller owns `reader`. validateArchive closes it exactly once on every
 * path. A close failure replaces every other result.
 */
import type { ArchiveReader } from "../ports/archives.js";
import {
  CoreRowError,
  parseCoreRow,
  type CoreSourceScope,
} from "./entities/core.js";
import { HistoryRowError, parseHistoryRow } from "./entities/history.js";
import {
  KnowledgeMetricsRowError,
  parseKnowledgeMetricsRow,
} from "./entities/knowledge-metrics.js";
import { entityPath } from "./protocol/manifest.js";
import { readNdjsonObjects } from "./protocol/streams.js";
import {
  ArchiveFormatError,
  COMPOSITE_ENTITY_NAMES,
  ENTITY_NAMES,
  PRODUCTION_LIMITS,
  type EntityName,
  type PlannedEntry,
} from "./protocol/archive-types.js";

/** Safe-integer representation ceiling. Not a source quota and not a license cap. */
export const IMPORT_COMPUTATIONAL_ROW_CEILING = Number.MAX_SAFE_INTEGER;

const ISSUE_LIMIT = 100;
const EMAIL_LIMIT = 320;
const MONTH_RE = /^\d{4}-\d{2}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const COMPOSITE = new Set<string>(COMPOSITE_ENTITY_NAMES);

export const ImportValidationCodes = {
  max_rows: "import_max_rows",
  row_budget: "import_row_budget",
  owner_email: "import_owner_email",
  close_failed: "import_close_failed",
  cancelled: "import_cancelled",
  duplicate_identity: "import_duplicate_identity",
  missing_parent: "import_missing_parent",
  source_ids: "import_source_ids",
  unreferenced_file: "import_unreferenced_file",
  missing_file: "import_missing_file",
  attachment_bytes: "import_attachment_bytes",
  attachment_media_type: "import_attachment_media_type",
  workspace_count: "import_workspace_count",
  archive: "import_archive",
} as const;

export type ImportValidationCode =
  (typeof ImportValidationCodes)[keyof typeof ImportValidationCodes];

export const ImportWarningCodes = {
  owner_invitation_excluded: "owner_invitation_excluded",
} as const;

export type ImportWarningCode =
  (typeof ImportWarningCodes)[keyof typeof ImportWarningCodes];

/** Safe scalar. message is the code. No row body, email, path, or cause text. */
export class ImportValidationError extends Error {
  readonly code: string;
  readonly entry?: string;
  readonly line?: number;

  constructor(code: string, entry?: string, line?: number) {
    super(code);
    this.name = "ImportValidationError";
    this.code = code;
    if (entry !== undefined) this.entry = entry;
    if (line !== undefined) this.line = line;
  }
}

export interface ImportValidationOptions {
  /** Trusted measurement already checked by openArchive. The reader does not retain it. */
  readonly archiveHash: string;
  /**
   * Trusted finite computational budget. Required. Must be a safe integer
   * from 1 through IMPORT_COMPUTATIONAL_ROW_CEILING inclusive.
   * Count is total entity rows in the archive, checked while streaming,
   * before cross-reference indexes are retained for further rows.
   */
  readonly maxRows: number;
  /** Trusted target owner email. Used only to exclude a quota seat. Never logged. */
  readonly targetOwnerEmail: string;
  readonly signal?: AbortSignal;
}

export interface ImportValidationIssue {
  readonly code: string;
  readonly entry?: string;
  readonly line?: number;
}

/**
 * Bounded identity metadata for a later staging phase.
 * IDs and hashes only. No row bodies, emails, filenames, or filesystem paths.
 */
export interface ImportPreparation {
  readonly workspaceId: string;
  readonly siteIds: readonly string[];
  readonly fileSha256: readonly string[];
  readonly attachmentCount: number;
}

/** Public summary from INTERFACES.md plus the fields this phase records. */
export interface ImportValidationResult {
  readonly archive_hash: string;
  readonly schema_version: "1.0";
  readonly valid: boolean;
  readonly counts: Record<EntityName, number>;
  readonly expanded_bytes: string;
  readonly materialized_file_bytes: string;
  readonly sites: number;
  readonly invitations: number;
  readonly knowledgeSources: number;
  readonly knowledgeChunks: number;
  readonly dialogsByUtcMonth: Readonly<Record<string, number>>;
  readonly warnings: readonly string[];
  readonly errors: readonly ImportValidationIssue[];
  readonly preparation: ImportPreparation;
}

interface Identity {
  readonly id: string;
  index(): void;
}

interface OriginRef {
  readonly siteId: string;
  readonly line: number;
}

interface ContactRef {
  readonly visitorId: string;
  readonly siteId: string;
  readonly line: number;
}

interface ConversationRef {
  readonly siteId: string;
  readonly visitorId: string;
  readonly previousId: string | null;
  readonly assigneeId: string | null;
  readonly line: number;
}

interface MessageRef {
  readonly siteId: string;
  readonly conversationId: string;
  readonly senderKind: "visitor" | "agent" | "ai";
  readonly senderId: string | null;
  readonly line: number;
}

interface AttachmentRef {
  readonly siteId: string;
  readonly visitorId: string;
  readonly conversationId: string;
  readonly messageId: string | null;
  readonly sha256: string;
  readonly byteSize: number;
  readonly mime: string;
  readonly line: number;
}

interface EventRef {
  readonly siteId: string;
  readonly conversationId: string;
  readonly messageId: string | null;
  readonly assigneeId: string | null;
  readonly line: number;
}

interface ActorRef {
  readonly actorId: string;
  readonly line: number;
}

interface TagLinkRef {
  readonly conversationId: string;
  readonly tagId: string;
  readonly line: number;
}

interface SiteOptionalRef {
  readonly siteId: string | null;
  readonly line: number;
}

interface SourceRef {
  readonly id: string;
  readonly siteId: string;
  readonly currentVersionId: string | null;
  readonly draftVersionId: string | null;
  readonly line: number;
}

interface VersionRef {
  readonly siteId: string;
  readonly sourceId: string;
  readonly version: number;
  readonly line: number;
}

interface ChunkRef {
  readonly siteId: string;
  readonly sourceId: string;
  readonly versionId: string;
  readonly sourceVersion: number;
  readonly line: number;
}

interface ScheduleRef {
  readonly siteId: string;
  readonly version: number;
  readonly line: number;
}

interface CycleRef {
  readonly siteId: string;
  readonly conversationId: string;
  readonly scheduleVersion: number | null;
  readonly line: number;
}

interface ConversationSiteRef {
  readonly siteId: string;
  readonly conversationId: string;
  readonly line: number;
}

function assertOptions(options: ImportValidationOptions): void {
  if (
    typeof options.maxRows !== "number" ||
    !Number.isSafeInteger(options.maxRows) ||
    options.maxRows < 1 ||
    options.maxRows > IMPORT_COMPUTATIONAL_ROW_CEILING
  ) {
    throw new ImportValidationError(ImportValidationCodes.max_rows);
  }
  if (
    typeof options.archiveHash !== "string" ||
    !HASH_RE.test(options.archiveHash)
  ) {
    throw new ImportValidationError(ImportValidationCodes.archive);
  }
  if (
    typeof options.targetOwnerEmail !== "string" ||
    options.targetOwnerEmail.length === 0 ||
    options.targetOwnerEmail.length > EMAIL_LIMIT
  ) {
    throw new ImportValidationError(ImportValidationCodes.owner_email);
  }
}

function operational(error: unknown): ImportValidationError {
  if (error instanceof ImportValidationError) return error;
  if (
    error instanceof ArchiveFormatError &&
    error.code === "stream_cancelled"
  ) {
    return new ImportValidationError(ImportValidationCodes.cancelled);
  }
  return new ImportValidationError(ImportValidationCodes.archive);
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted)
    throw new ImportValidationError(ImportValidationCodes.cancelled);
}

function isComposite(entity: EntityName): boolean {
  return COMPOSITE.has(entity);
}

function utcMonth(timestamp: string): string | undefined {
  const month = timestamp.slice(0, 7);
  if (!MONTH_RE.test(month)) return undefined;
  return month;
}

function ownString(payload: object, key: string): string | null {
  if (!Object.hasOwn(payload, key)) return null;
  const value = Object.getOwnPropertyDescriptor(payload, key)?.value;
  return typeof value === "string" ? value : null;
}

/**
 * Shape-check `reader` and close it exactly once.
 * Archive defects return valid:false. Operational failures throw ImportValidationError.
 * A valid summary is not import activation or source retirement.
 */
export async function validateArchive(
  reader: ArchiveReader,
  options: ImportValidationOptions,
): Promise<ImportValidationResult> {
  let failure: ImportValidationError | undefined;
  let result: ImportValidationResult | undefined;
  try {
    assertOptions(options);
    throwIfCancelled(options.signal);
    result = await inspect(reader, options);
  } catch (error) {
    failure = operational(error);
  }
  try {
    await reader.close();
  } catch {
    throw new ImportValidationError(ImportValidationCodes.close_failed);
  }
  if (failure) throw failure;
  if (options.signal?.aborted)
    throw new ImportValidationError(ImportValidationCodes.cancelled);
  if (result === undefined)
    throw new ImportValidationError(ImportValidationCodes.archive);
  return result;
}

async function inspect(
  reader: ArchiveReader,
  options: ImportValidationOptions,
): Promise<ImportValidationResult> {
  const signal = options.signal;
  const ownerKey = options.targetOwnerEmail.toLowerCase();
  const scope: CoreSourceScope = {
    workspaceId: reader.manifest.source.workspace_id,
    selectedSiteIds: reader.manifest.scope.site_ids,
  };
  const issues: ImportValidationIssue[] = [];
  let discarded = false;
  const add = (code: string, entry?: string, line?: number): void => {
    if (issues.length >= ISSUE_LIMIT) {
      discarded = true;
      return;
    }
    if (entry !== undefined && line !== undefined)
      issues.push({ code, entry, line });
    else if (entry !== undefined) issues.push({ code, entry });
    else issues.push({ code });
  };
  const record = (error: unknown, entry: string, line?: number): void => {
    if (error instanceof ImportValidationError) throw error;
    if (
      error instanceof ArchiveFormatError &&
      error.code === "stream_cancelled"
    ) {
      throw new ImportValidationError(ImportValidationCodes.cancelled);
    }
    if (
      error instanceof CoreRowError ||
      error instanceof HistoryRowError ||
      error instanceof KnowledgeMetricsRowError ||
      error instanceof ArchiveFormatError
    ) {
      add(error.code, entry, line);
      return;
    }
    add(ImportValidationCodes.archive, entry, line);
  };

  const counts = new Map<EntityName, number>();
  const declared = new Map<EntityName, number>();
  for (const entity of reader.manifest.entities)
    declared.set(entity.name, entity.count);
  const manifestFiles = new Map<
    string,
    { readonly bytes: bigint; readonly media: string }
  >();
  for (const file of reader.manifest.files) {
    manifestFiles.set(file.sha256, {
      bytes: BigInt(file.bytes),
      media: file.media_type,
    });
  }
  const readSizes = new Map<string, bigint>();

  const actors = new Set<string>();
  const auditActors: ActorRef[] = [];
  const sites = new Set<string>();
  const visitors = new Map<
    string,
    { readonly siteId: string; readonly line: number }
  >();
  const contactVisitors = new Set<string>();
  const contacts: ContactRef[] = [];
  const origins: OriginRef[] = [];
  const conversations = new Map<string, ConversationRef>();
  const messages = new Map<string, MessageRef>();
  const attachments: AttachmentRef[] = [];
  const events: EventRef[] = [];
  const tags = new Set<string>();
  const tagLinks: TagLinkRef[] = [];
  const canned: SiteOptionalRef[] = [];
  const sources = new Map<string, SourceRef>();
  const versions = new Map<string, VersionRef>();
  const chunks: ChunkRef[] = [];
  const schedules = new Map<string, number>();
  const cycles: CycleRef[] = [];
  const ratings: ConversationSiteRef[] = [];
  const resolutions: ConversationSiteRef[] = [];
  const months = new Map<string, number>();
  const seats = new Set<string>();
  let sawOwner = false;
  let rows = 0;
  let materialized = 0n;

  const parent = (ok: boolean, entry: string, line: number): void => {
    if (!ok) add(ImportValidationCodes.missing_parent, entry, line);
  };

  const consume = (
    entity: EntityName,
    value: unknown,
    line: number,
  ): Identity => {
    switch (entity) {
      case "workspace": {
        const row = parseCoreRow(entity, value, scope);
        return { id: row.id, index() {} };
      }
      case "sites": {
        const row = parseCoreRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            sites.add(row.id);
          },
        };
      }
      case "site_origins": {
        const row = parseCoreRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            origins.push({ siteId: row.site_id, line });
          },
        };
      }
      case "visitors": {
        const row = parseCoreRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            visitors.set(row.id, { siteId: row.site_id, line });
          },
        };
      }
      case "contacts": {
        const row = parseCoreRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            if (contactVisitors.has(row.visitor_id)) {
              add(
                ImportValidationCodes.duplicate_identity,
                entityPath(entity),
                line,
              );
            } else {
              contactVisitors.add(row.visitor_id);
            }
            contacts.push({
              visitorId: row.visitor_id,
              siteId: row.site_id,
              line,
            });
          },
        };
      }
      case "conversations": {
        const row = parseCoreRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            conversations.set(row.id, {
              siteId: row.site_id,
              visitorId: row.visitor_id,
              previousId: row.previous_id,
              assigneeId: row.historical_assignee_id,
              line,
            });
            const month = utcMonth(row.created_at);
            if (month !== undefined)
              months.set(month, (months.get(month) ?? 0) + 1);
          },
        };
      }
      case "messages": {
        const row = parseCoreRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            messages.set(row.id, {
              siteId: row.site_id,
              conversationId: row.conversation_id,
              senderKind: row.sender_kind,
              senderId: row.sender_id,
              line,
            });
          },
        };
      }
      case "attachments": {
        const row = parseCoreRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            materialized += BigInt(row.byte_size);
            attachments.push({
              siteId: row.site_id,
              visitorId: row.visitor_id,
              conversationId: row.conversation_id,
              messageId: row.message_id,
              sha256: row.sha256,
              byteSize: row.byte_size,
              mime: row.mime,
              line,
            });
          },
        };
      }
      case "conversation_events": {
        const row = parseHistoryRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            events.push({
              siteId: row.site_id,
              conversationId: row.conversation_id,
              messageId: ownString(row.payload, "message_id"),
              assigneeId: ownString(row.payload, "assignee_membership_id"),
              line,
            });
          },
        };
      }
      case "historical_actors": {
        const row = parseHistoryRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            actors.add(row.id);
          },
        };
      }
      case "invitation_intents": {
        const row = parseHistoryRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            const email = row.email.toLowerCase();
            if (email === ownerKey) sawOwner = true;
            else seats.add(email);
          },
        };
      }
      case "tags": {
        const row = parseHistoryRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            tags.add(row.id);
          },
        };
      }
      case "conversation_tags": {
        const row = parseHistoryRow(entity, value, scope);
        const id = `${row.workspace_id}\0${row.conversation_id}\0${row.tag_id}`;
        return {
          id,
          index() {
            tagLinks.push({
              conversationId: row.conversation_id,
              tagId: row.tag_id,
              line,
            });
          },
        };
      }
      case "canned_replies": {
        const row = parseHistoryRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            canned.push({ siteId: row.site_id, line });
          },
        };
      }
      case "audit_events": {
        const row = parseHistoryRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            auditActors.push({ actorId: row.actor.id, line });
          },
        };
      }
      case "knowledge_sources": {
        const row = parseKnowledgeMetricsRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            sources.set(row.id, {
              id: row.id,
              siteId: row.site_id,
              currentVersionId: row.current_version_id,
              draftVersionId: row.draft_version_id,
              line,
            });
          },
        };
      }
      case "knowledge_source_versions": {
        const row = parseKnowledgeMetricsRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            versions.set(row.id, {
              siteId: row.site_id,
              sourceId: row.source_id,
              version: row.version,
              line,
            });
          },
        };
      }
      case "knowledge_chunks": {
        const row = parseKnowledgeMetricsRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            chunks.push({
              siteId: row.site_id,
              sourceId: row.source_id,
              versionId: row.source_version_id,
              sourceVersion: row.source_version,
              line,
            });
          },
        };
      }
      case "business_schedules": {
        const row = parseKnowledgeMetricsRow(entity, value, scope);
        const id = `${row.workspace_id}\0${row.site_id}\0${row.version}`;
        return {
          id,
          index() {
            schedules.set(`${row.site_id}\0${row.version}`, line);
          },
        };
      }
      case "service_cycles": {
        const row = parseKnowledgeMetricsRow(entity, value, scope);
        return {
          id: row.id,
          index() {
            cycles.push({
              siteId: row.site_id,
              conversationId: row.conversation_id,
              scheduleVersion: row.schedule_version,
              line,
            });
          },
        };
      }
      case "csat_ratings": {
        const row = parseKnowledgeMetricsRow(entity, value, scope);
        const id = `${row.workspace_id}\0${row.site_id}\0${row.conversation_id}\0${row.resolution_no}`;
        return {
          id,
          index() {
            ratings.push({
              siteId: row.site_id,
              conversationId: row.conversation_id,
              line,
            });
          },
        };
      }
      case "ai_confirmed_resolutions": {
        const row = parseKnowledgeMetricsRow(entity, value, scope);
        const id = `${row.workspace_id}\0${row.site_id}\0${row.conversation_id}\0${row.resolution_no}`;
        return {
          id,
          index() {
            resolutions.push({
              siteId: row.site_id,
              conversationId: row.conversation_id,
              line,
            });
          },
        };
      }
      default:
        return assertNever(entity);
    }
  };

  const readEntity = async (
    entry: PlannedEntry,
    entity: EntityName,
  ): Promise<void> => {
    throwIfCancelled(signal);
    const entryName = entityPath(entity);
    const listedRaw = isComposite(entity)
      ? undefined
      : reader.manifest.source_ids[entity];
    const listed = listedRaw === undefined ? null : new Set(listedRaw);
    if (!isComposite(entity) && listed === null)
      add(ImportValidationCodes.source_ids, entryName);
    const seen = new Set<string>();
    let line = 0;
    let completed = false;
    let overBudget = false;
    let bytes = 0n;
    try {
      const opened = reader.open(entry.name);
      const metered = (async function* counted(): AsyncGenerator<Uint8Array> {
        for await (const chunk of opened) {
          bytes += BigInt(chunk.byteLength);
          yield chunk;
        }
      })();
      for await (const value of readNdjsonObjects(metered, { signal })) {
        if (overBudget) continue;
        line += 1;
        if (rows >= options.maxRows) {
          overBudget = true;
          continue;
        }
        rows += 1;
        try {
          const identity = consume(entity, value, line);
          if (seen.has(identity.id))
            add(ImportValidationCodes.duplicate_identity, entryName, line);
          else {
            seen.add(identity.id);
            identity.index();
          }
          if (listed !== null && !listed.has(identity.id)) {
            add(ImportValidationCodes.source_ids, entryName, line);
          }
        } catch (error) {
          record(error, entryName, line);
        }
      }
      completed = true;
    } catch (error) {
      record(error, entryName, line > 0 ? line : undefined);
    }
    if (overBudget)
      throw new ImportValidationError(ImportValidationCodes.row_budget);
    counts.set(entity, line);
    if (!completed) return;
    if (bytes !== entry.expandedBytes) add("entry_size_mismatch", entryName);
    const expected = declared.get(entity);
    if (expected === undefined || expected !== line)
      add("entry_count", entryName);
    if (listed !== null) {
      for (const id of listed) {
        if (!seen.has(id)) {
          add(ImportValidationCodes.source_ids, entryName);
          break;
        }
      }
    }
  };

  const readFile = async (entry: PlannedEntry, sha: string): Promise<void> => {
    throwIfCancelled(signal);
    const entryName = `files/${sha}`;
    let bytes = 0n;
    let completed = false;
    try {
      for await (const chunk of reader.open(entry.name)) {
        bytes += BigInt(chunk.byteLength);
      }
      completed = true;
    } catch (error) {
      record(error, entryName);
    }
    if (!completed) return;
    readSizes.set(sha, bytes);
    if (bytes !== entry.expandedBytes) add("entry_size_mismatch", entryName);
    const declaredFile = manifestFiles.get(sha);
    if (declaredFile === undefined || declaredFile.bytes !== bytes)
      add("entry_size_mismatch", entryName);
  };

  for (const entry of reader.entries) {
    throwIfCancelled(signal);
    if (entry.kind === "manifest") continue;
    if (entry.kind === "entity" && entry.entity !== undefined) {
      await readEntity(entry, entry.entity);
      continue;
    }
    if (entry.kind === "file" && entry.fileSha256 !== undefined) {
      await readFile(entry, entry.fileSha256);
      continue;
    }
    add(ImportValidationCodes.archive, entry.name);
  }

  for (const name of ENTITY_NAMES) {
    if (!declared.has(name) || !counts.has(name))
      add(ImportValidationCodes.archive, entityPath(name));
  }

  if ((counts.get("workspace") ?? 0) !== 1) {
    add(ImportValidationCodes.workspace_count, entityPath("workspace"));
  }

  const convEntry = entityPath("conversations");
  for (const [id, row] of conversations) {
    const visitor = visitors.get(row.visitorId);
    parent(
      visitor !== undefined && visitor.siteId === row.siteId,
      convEntry,
      row.line,
    );
    if (row.assigneeId !== null)
      parent(actors.has(row.assigneeId), convEntry, row.line);
    if (row.previousId !== null) {
      const previous = conversations.get(row.previousId);
      parent(
        previous !== undefined &&
          previous.siteId === row.siteId &&
          previous.visitorId === row.visitorId &&
          previous !== row,
        convEntry,
        row.line,
      );
    }
    void id;
  }
  for (const row of origins)
    parent(sites.has(row.siteId), entityPath("site_origins"), row.line);
  for (const row of contacts) {
    const visitor = visitors.get(row.visitorId);
    parent(
      visitor !== undefined && visitor.siteId === row.siteId,
      entityPath("contacts"),
      row.line,
    );
  }
  for (const [id, row] of messages) {
    const conversation = conversations.get(row.conversationId);
    let ok = conversation !== undefined && conversation.siteId === row.siteId;
    if (
      ok &&
      conversation !== undefined &&
      row.senderKind === "visitor" &&
      row.senderId !== null
    ) {
      ok = row.senderId === conversation.visitorId;
    }
    parent(ok, entityPath("messages"), row.line);
    if (row.senderKind === "agent" && row.senderId !== null) {
      parent(actors.has(row.senderId), entityPath("messages"), row.line);
    }
    void id;
  }
  for (const row of attachments) {
    const conversation = conversations.get(row.conversationId);
    let ok =
      conversation !== undefined &&
      conversation.siteId === row.siteId &&
      conversation.visitorId === row.visitorId;
    if (row.messageId !== null) {
      const message = messages.get(row.messageId);
      ok =
        ok &&
        message !== undefined &&
        message.siteId === row.siteId &&
        message.conversationId === row.conversationId;
    }
    parent(ok, entityPath("attachments"), row.line);
    const size = readSizes.get(row.sha256);
    const meta = manifestFiles.get(row.sha256);
    if (size === undefined || meta === undefined) {
      add(
        ImportValidationCodes.missing_file,
        entityPath("attachments"),
        row.line,
      );
    } else {
      if (size !== BigInt(row.byteSize)) {
        add(
          ImportValidationCodes.attachment_bytes,
          entityPath("attachments"),
          row.line,
        );
      }
      if (meta.media !== row.mime) {
        add(
          ImportValidationCodes.attachment_media_type,
          entityPath("attachments"),
          row.line,
        );
      }
    }
  }
  for (const row of events) {
    const conversation = conversations.get(row.conversationId);
    let ok = conversation !== undefined && conversation.siteId === row.siteId;
    if (row.messageId !== null) {
      const message = messages.get(row.messageId);
      ok =
        ok &&
        message !== undefined &&
        message.siteId === row.siteId &&
        message.conversationId === row.conversationId;
    }
    parent(ok, entityPath("conversation_events"), row.line);
    if (row.assigneeId !== null) {
      parent(
        actors.has(row.assigneeId),
        entityPath("conversation_events"),
        row.line,
      );
    }
  }
  for (const row of auditActors) {
    parent(actors.has(row.actorId), entityPath("audit_events"), row.line);
  }
  for (const row of tagLinks) {
    const conversation = conversations.get(row.conversationId);
    parent(
      conversation !== undefined && tags.has(row.tagId),
      entityPath("conversation_tags"),
      row.line,
    );
  }
  for (const row of canned) {
    if (row.siteId !== null)
      parent(sites.has(row.siteId), entityPath("canned_replies"), row.line);
  }
  for (const source of sources.values()) {
    const checkVersion = (versionId: string | null): void => {
      if (versionId === null) return;
      const version = versions.get(versionId);
      parent(
        version !== undefined &&
          version.sourceId === source.id &&
          version.siteId === source.siteId,
        entityPath("knowledge_sources"),
        source.line,
      );
    };
    checkVersion(source.currentVersionId);
    checkVersion(source.draftVersionId);
  }
  for (const version of versions.values()) {
    const source = sources.get(version.sourceId);
    parent(
      source !== undefined && source.siteId === version.siteId,
      entityPath("knowledge_source_versions"),
      version.line,
    );
  }
  for (const row of chunks) {
    const version = versions.get(row.versionId);
    parent(
      version !== undefined &&
        version.siteId === row.siteId &&
        version.sourceId === row.sourceId &&
        version.version === row.sourceVersion,
      entityPath("knowledge_chunks"),
      row.line,
    );
  }
  for (const [key, line] of schedules) {
    const siteId = key.slice(0, key.indexOf("\0"));
    parent(sites.has(siteId), entityPath("business_schedules"), line);
  }
  for (const row of cycles) {
    const conversation = conversations.get(row.conversationId);
    let ok = conversation !== undefined && conversation.siteId === row.siteId;
    if (row.scheduleVersion !== null)
      ok = ok && schedules.has(`${row.siteId}\0${row.scheduleVersion}`);
    parent(ok, entityPath("service_cycles"), row.line);
  }
  for (const row of ratings) {
    const conversation = conversations.get(row.conversationId);
    parent(
      conversation !== undefined && conversation.siteId === row.siteId,
      entityPath("csat_ratings"),
      row.line,
    );
  }
  for (const row of resolutions) {
    const conversation = conversations.get(row.conversationId);
    parent(
      conversation !== undefined && conversation.siteId === row.siteId,
      entityPath("ai_confirmed_resolutions"),
      row.line,
    );
  }

  const referenced = new Set<string>();
  for (const row of attachments) referenced.add(row.sha256);
  for (const sha of manifestFiles.keys()) {
    if (!referenced.has(sha))
      add(ImportValidationCodes.unreferenced_file, `files/${sha}`);
  }
  if (materialized > PRODUCTION_LIMITS.maxExpandedBytes) {
    add(ImportValidationCodes.attachment_bytes, entityPath("attachments"));
  }

  throwIfCancelled(signal);

  let expanded = 0n;
  for (const entry of reader.entries) expanded += entry.expandedBytes;
  const dialogsByUtcMonth: Record<string, number> = {};
  for (const [month, count] of months) {
    if (!MONTH_RE.test(month)) continue;
    dialogsByUtcMonth[month] = count;
  }
  const countRecord = emptyCounts();
  for (const name of ENTITY_NAMES) countRecord[name] = counts.get(name) ?? 0;
  const siteIds = reader.manifest.scope.site_ids.slice();
  const fileSha256: string[] = [];
  for (const file of reader.manifest.files) fileSha256.push(file.sha256);

  return {
    archive_hash: options.archiveHash,
    schema_version: "1.0",
    valid: issues.length === 0 && !discarded,
    counts: countRecord,
    expanded_bytes: expanded.toString(),
    materialized_file_bytes: materialized.toString(),
    sites: siteIds.length,
    invitations: seats.size,
    knowledgeSources: countRecord.knowledge_sources ?? 0,
    knowledgeChunks: countRecord.knowledge_chunks ?? 0,
    dialogsByUtcMonth,
    warnings: sawOwner ? [ImportWarningCodes.owner_invitation_excluded] : [],
    errors: issues,
    preparation: {
      workspaceId: scope.workspaceId,
      siteIds,
      fileSha256,
      attachmentCount: attachments.length,
    },
  };
}

function emptyCounts(): Record<EntityName, number> {
  return {
    workspace: 0,
    sites: 0,
    site_origins: 0,
    visitors: 0,
    contacts: 0,
    conversations: 0,
    messages: 0,
    conversation_events: 0,
    attachments: 0,
    historical_actors: 0,
    invitation_intents: 0,
    tags: 0,
    conversation_tags: 0,
    canned_replies: 0,
    knowledge_sources: 0,
    knowledge_source_versions: 0,
    knowledge_chunks: 0,
    business_schedules: 0,
    service_cycles: 0,
    csat_ratings: 0,
    ai_confirmed_resolutions: 0,
    audit_events: 0,
  };
}

function assertNever(value: never): never {
  throw new ImportValidationError(ImportValidationCodes.archive, String(value));
}
