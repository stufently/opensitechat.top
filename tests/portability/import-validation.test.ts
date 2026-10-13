/**
 * Acceptance tests for validateArchive. They build real ZIP archives with
 * writeArchive and read them with openArchive. yazl and yauzl are installed.
 * The stub closes the reader and throws IMPORT_NOT_IMPLEMENTED, so summary
 * assertions fail until the streaming validator exists. Close failure is safe.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { test } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  openArchive,
  writeArchive,
  type ArchiveReader,
} from "../../packages/adapters/src/portability/zip.js";
import {
  ImportValidationCodes,
  ImportValidationError,
  ImportWarningCodes,
  validateArchive,
  type ImportValidationOptions,
  type ImportValidationResult,
} from "../../packages/domain/src/portability/import-validation.js";
import { knowledgeBodyHash } from "../../packages/domain/src/portability/entities/knowledge-metrics.js";
import {
  COMPOSITE_ENTITY_NAMES,
  ENTITY_NAMES,
  type EntityName,
  type ManifestV1,
} from "../../packages/domain/src/portability/protocol/archive-types.js";

const WS = "11111111-1111-4111-8111-111111111111";
const SITE_A = "22222222-2222-4222-8222-222222222222";
const SITE_B = "23232323-2323-4232-8232-232323232323";
const ORIGIN = "33333333-3333-4333-8333-333333333333";
const VISITOR = "44444444-4444-4444-8444-444444444444";
const CONTACT = "55555555-5555-4555-8555-555555555555";
const CONV_A = "66666666-6666-4666-8666-666666666666";
const CONV_B = "67676767-6767-4676-8676-676767676767";
const MESSAGE = "77777777-7777-4777-8777-777777777777";
const MESSAGE_B = "78787878-7878-4787-8787-787878787878";
const ATT_A = "88888888-8888-4888-8888-888888888888";
const ATT_B = "89898989-8989-4898-8898-898989898989";
const ACTOR = "99999999-9999-4999-8999-999999999999";
const INV_OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const INV_AGENT = "abababab-abab-4aba-8aba-abababababab";
const INV_AGENT_2 = "acacacac-acac-4aca-8aca-acacacacacac";
const TAG = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CANNED = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const EVENT = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const SOURCE = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const VERSION = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const CHUNK = "12121212-1212-4121-8121-121212121212";
const CYCLE = "13131313-1313-4131-8131-131313131313";
const AUDIT = "14141414-1414-4141-8141-141414141414";
const OUTSIDE_SITE = "15151515-1515-4151-8151-151515151515";
const MISSING_CONV = "16161616-1616-4161-8161-161616161616";
const ARCHIVE_ID = "17171717-1717-4171-8171-171717171717";
const LEDGER = "18181818-1818-4181-8181-181818181818";
const OWNER_EMAIL = "Owner@Example.com";
const BODY = "SECRET_BODY_TOKEN";
const FILENAME = "secret-name.txt";
const TS = "2024-06-01T00:00:00.000Z";
const TS_OCT = "2026-10-12T15:04:05.000Z";
const TS_NOV = "2026-11-01T00:00:00.000Z";
const FILE_BODY = Buffer.from("abcd");
const MEDIA = "image/png";

const COMPOSITE = new Set<string>(COMPOSITE_ENTITY_NAMES);
const ENTITY_ORDER: readonly EntityName[] = [
  "messages",
  ...ENTITY_NAMES.filter((name) => name !== "messages"),
];

type RowMap = { [E in EntityName]: Record<string, unknown>[] };
type FileBody = { readonly body: Buffer; readonly mediaType: string };

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function ndjson(rows: readonly Record<string, unknown>[]): Buffer {
  if (rows.length === 0) return Buffer.alloc(0);
  return Buffer.from(`${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

function webStream(chunk: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (chunk.byteLength > 0) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function conversation(
  id: string,
  createdAt: string,
  withMessage: boolean,
): Record<string, unknown> {
  return {
    id,
    workspace_id: WS,
    site_id: SITE_A,
    visitor_id: VISITOR,
    previous_id: null,
    status: "open",
    resolution_no: 0,
    next_seq: withMessage ? "2" : "1",
    last_public_seq: withMessage ? "1" : "0",
    retention_floor: "0",
    public_retention_floor: "0",
    visibility_epoch: 0,
    historical_assignee_id: ACTOR,
    opened_at: createdAt,
    resolved_at: null,
    created_at: createdAt,
    updated_at: createdAt,
  };
}

function attachment(
  id: string,
  ordinal: number,
  fileSha: string,
): Record<string, unknown> {
  return {
    id,
    workspace_id: WS,
    site_id: SITE_A,
    visitor_id: VISITOR,
    conversation_id: CONV_A,
    message_id: MESSAGE,
    ordinal,
    mime: MEDIA,
    filename: FILENAME,
    byte_size: FILE_BODY.byteLength,
    width: null,
    height: null,
    sha256: fileSha,
    created_at: TS,
    updated_at: TS,
  };
}

function coherentRows(fileSha: string): RowMap {
  const versionBody = "hello knowledge";
  const rows = Object.fromEntries(
    ENTITY_NAMES.map((name) => [name, []]),
  ) as unknown as RowMap;
  rows.workspace.push({
    id: WS,
    name: "Acme",
    retention_days: 90,
    pending_retention_days: null,
    retention_delete_after: null,
    created_at: TS,
    updated_at: TS,
  });
  rows.sites.push(
    {
      id: SITE_A,
      workspace_id: WS,
      name: "Shop",
      default_locale: "en",
      timezone: "UTC",
      settings: {},
      engagement: null,
      created_at: TS,
      updated_at: TS,
    },
    {
      id: SITE_B,
      workspace_id: WS,
      name: "Disabled shop",
      default_locale: "en",
      timezone: "UTC",
      settings: {},
      engagement: null,
      created_at: TS,
      updated_at: TS,
    },
  );
  rows.site_origins.push({
    id: ORIGIN,
    workspace_id: WS,
    site_id: SITE_A,
    origin: "https://shop.example",
    created_at: TS,
    updated_at: TS,
  });
  rows.visitors.push({
    id: VISITOR,
    workspace_id: WS,
    site_id: SITE_A,
    external_user_id: null,
    blocked_at: null,
    created_at: TS,
    updated_at: TS,
  });
  rows.contacts.push({
    id: CONTACT,
    workspace_id: WS,
    site_id: SITE_A,
    visitor_id: VISITOR,
    display_name: null,
    email: null,
    phone: null,
    created_at: TS,
    updated_at: TS,
  });
  rows.conversations.push(
    conversation(CONV_A, TS, true),
    conversation(CONV_B, TS_OCT, false),
  );
  rows.messages.push({
    id: MESSAGE,
    workspace_id: WS,
    site_id: SITE_A,
    conversation_id: CONV_A,
    seq: "1",
    public_seq: "1",
    sender_kind: "visitor",
    sender_id: VISITOR,
    visibility: "public",
    body: BODY,
    created_at: TS_NOV,
  });
  rows.conversation_events.push({
    id: EVENT,
    workspace_id: WS,
    site_id: SITE_A,
    conversation_id: CONV_A,
    seq: "1",
    public_seq: "1",
    type: "message.created",
    payload: { message_id: MESSAGE },
    created_at: TS_NOV,
  });
  rows.attachments.push(
    attachment(ATT_A, 0, fileSha),
    attachment(ATT_B, 1, fileSha),
  );
  rows.historical_actors.push({
    id: ACTOR,
    workspace_id: WS,
    display_name: "Pat",
  });
  rows.invitation_intents.push(
    {
      id: INV_OWNER,
      workspace_id: WS,
      email: OWNER_EMAIL.toLowerCase(),
      role: "admin",
      display_name: null,
      created_at: TS,
    },
    {
      id: INV_AGENT,
      workspace_id: WS,
      email: "Agent@Example.com",
      role: "agent",
      display_name: null,
      created_at: TS,
    },
    {
      id: INV_AGENT_2,
      workspace_id: WS,
      email: "agent@example.com",
      role: "agent",
      display_name: null,
      created_at: TS,
    },
  );
  rows.tags.push({ id: TAG, workspace_id: WS, name: "vip", color: "#112233" });
  rows.conversation_tags.push({
    workspace_id: WS,
    conversation_id: CONV_A,
    tag_id: TAG,
  });
  rows.canned_replies.push({
    id: CANNED,
    workspace_id: WS,
    site_id: SITE_A,
    title: "Hi",
    shortcut: "hi",
    body: "canned",
    created_at: TS,
    updated_at: TS,
  });
  rows.knowledge_sources.push({
    id: SOURCE,
    workspace_id: WS,
    site_id: SITE_A,
    title: "Guide",
    body: versionBody,
    published: true,
    version: 1,
    kind: "text",
    locale: "en",
    state: "ready",
    current_version_id: VERSION,
    draft_version_id: null,
    url: null,
    public_url_allowed: false,
    created_at: TS,
    updated_at: TS,
  });
  rows.knowledge_source_versions.push({
    id: VERSION,
    workspace_id: WS,
    site_id: SITE_A,
    source_id: SOURCE,
    version: 1,
    title: "Guide",
    body: versionBody,
    locale: "en",
    content_hash: knowledgeBodyHash(versionBody),
    state: "ready",
    created_at: TS,
  });
  rows.knowledge_chunks.push({
    id: CHUNK,
    workspace_id: WS,
    site_id: SITE_A,
    source_id: SOURCE,
    source_version_id: VERSION,
    source_version: 1,
    ordinal: 0,
    body: "chunk",
    locale: "en",
  });
  rows.business_schedules.push({
    workspace_id: WS,
    site_id: SITE_A,
    version: 1,
    timezone: "UTC",
    weekly: [],
    exceptions: [],
    created_at: TS,
  });
  rows.service_cycles.push({
    id: CYCLE,
    workspace_id: WS,
    site_id: SITE_A,
    conversation_id: CONV_A,
    cycle_no: 1,
    opened_at: TS,
    schedule_version: 1,
    schedule_snapshot: { timezone: "UTC", weekly: [], exceptions: [] },
    due_at: null,
    escalation_due_at: null,
    scheduling_reason: null,
    state: "pending",
    answered_at: null,
    closed_at: null,
    business_seconds: null,
    breached_at: null,
    escalated_at: null,
  });
  rows.csat_ratings.push({
    workspace_id: WS,
    site_id: SITE_A,
    conversation_id: CONV_A,
    resolution_no: 1,
    rating: "good",
    created_at: TS,
  });
  rows.ai_confirmed_resolutions.push({
    workspace_id: WS,
    site_id: SITE_A,
    conversation_id: CONV_A,
    resolution_no: 1,
    trigger_seq: "1",
    confirmed_at: TS,
  });
  rows.audit_events.push({
    id: AUDIT,
    workspace_id: WS,
    actor: { kind: "membership", id: ACTOR },
    action: "site.created",
    resource_id: SITE_A,
    metadata: {},
    created_at: TS,
  });
  return rows;
}

function rowId(
  entity: EntityName,
  row: Record<string, unknown>,
): string | undefined {
  if (COMPOSITE.has(entity)) return undefined;
  const id = row.id;
  if (typeof id !== "string") throw new Error(`missing id for ${entity}`);
  return id;
}

function manifestFor(rows: RowMap, files: readonly FileBody[]): ManifestV1 {
  const entities = ENTITY_ORDER.map((name) => {
    const body = ndjson(rows[name]);
    return {
      name,
      path: `entities/${name}.ndjson`,
      count: rows[name].length,
      bytes: String(body.byteLength),
      sha256: sha256(body),
    };
  });
  const sourceIds: Record<string, string[]> = {};
  for (const name of ENTITY_ORDER) {
    if (COMPOSITE.has(name)) continue;
    sourceIds[name] = rows[name].map((row) => rowId(name, row)!);
  }
  return {
    format: "opensitechat.workspace",
    schema_version: "1.0",
    archive_id: ARCHIVE_ID,
    created_at: TS,
    source_app_version: "1.0.0",
    source: {
      workspace_id: WS,
      origin_id: ORIGIN,
      ledger_id: LEDGER,
      snapshot_at: TS,
      journal_head: { cursor: "0", digest: "ab".repeat(32) },
    },
    scope: { site_ids: [SITE_A, SITE_B] },
    source_ids: sourceIds,
    entities,
    files: files.map((file) => ({
      sha256: sha256(file.body),
      bytes: String(file.body.byteLength),
      media_type: file.mediaType,
    })),
    dropped_metadata: ["accounts", "tokens"],
  };
}

async function withReader(
  rows: RowMap,
  files: readonly FileBody[],
  run: (
    reader: ArchiveReader,
    archiveHash: string,
    closes: () => number,
  ) => Promise<void>,
  patch?: (manifest: ManifestV1) => void,
): Promise<void> {
  const buffers = new Map<EntityName, Buffer>(
    ENTITY_ORDER.map((name) => [name, ndjson(rows[name])]),
  );
  const fileMap = new Map(files.map((file) => [sha256(file.body), file.body]));
  const manifest = manifestFor(rows, files);
  patch?.(manifest);
  const handle = writeArchive({
    manifest,
    openEntity: (name) => webStream(buffers.get(name) ?? Buffer.alloc(0)),
    openFile: (sum) => webStream(fileMap.get(sum) ?? Buffer.alloc(0)),
  });
  const parts: Buffer[] = [];
  const reader = handle.stream.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    parts.push(Buffer.from(next.value));
  }
  const bytes = Buffer.concat(parts);
  const completion = await handle.completion;
  const digest = sha256(bytes);
  assert.equal(completion.sha256, digest);
  const dir = await mkdtemp(join(tmpdir(), "import-validation-"));
  const path = join(dir, "archive.zip");
  try {
    await writeFile(path, bytes);
    const actualReader = await openArchive({
      path,
      expectedArchiveHash: digest,
    });
    const opened: ArchiveReader = { ...actualReader };
    let closes = 0;
    const original = opened.close.bind(opened);
    opened.close = async () => {
      closes += 1;
      await original();
    };
    try {
      await run(opened, digest, () => closes);
    } finally {
      if (closes === 0) await original();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function options(
  archiveHash: string,
  patch?: Partial<ImportValidationOptions>,
): ImportValidationOptions {
  return {
    archiveHash,
    maxRows: 1000,
    targetOwnerEmail: OWNER_EMAIL,
    ...patch,
  };
}

function assertNoSecrets(value: unknown): void {
  const text = JSON.stringify(value);
  assert.equal(text.includes(OWNER_EMAIL), false);
  assert.equal(text.includes(OWNER_EMAIL.toLowerCase()), false);
  assert.equal(text.includes(BODY), false);
  assert.equal(text.includes(FILENAME), false);
  assert.equal(text.includes("/tmp"), false);
  assert.equal(text.includes("SECRET_CLOSE"), false);
}

function assertSafeThrown(error: unknown, code: string): void {
  assert.ok(error instanceof ImportValidationError);
  assert.equal(error.code, code);
  assert.equal(error.message, code);
  assertNoSecrets(error);
}

const FILE: FileBody = { body: FILE_BODY, mediaType: MEDIA };

test("coherent archive reports counts, months, deduped invitations, and double materialization", async () => {
  const fileSha = sha256(FILE_BODY);
  await withReader(
    coherentRows(fileSha),
    [FILE],
    async (reader, archiveHash, closes) => {
      const expanded = reader.entries
        .reduce((sum, entry) => sum + entry.expandedBytes, 0n)
        .toString();
      const opened: string[] = [];
      const originalOpen = reader.open.bind(reader);
      reader.open = (name: string) => {
        opened.push(name);
        return originalOpen(name);
      };
      const result: ImportValidationResult = await validateArchive(
        reader,
        options(archiveHash),
      );
      assert.equal(closes(), 1);
      assert.equal(opened.includes("manifest.json"), false);
      for (const name of ENTITY_ORDER)
        assert.equal(opened.includes(`entities/${name}.ndjson`), true);
      assert.equal(opened.includes(`files/${fileSha}`), true);
      assert.equal(result.valid, true);
      assert.equal(result.schema_version, "1.0");
      assert.equal(result.archive_hash, archiveHash);
      assert.equal(result.errors.length, 0);
      assert.deepEqual(result.warnings, [
        ImportWarningCodes.owner_invitation_excluded,
      ]);
      assert.equal(result.counts.workspace, 1);
      assert.equal(result.sites, 2);
      assert.equal(result.counts.sites, 2);
      assert.equal(result.counts.invitation_intents, 3);
      assert.equal(result.invitations, 1);
      assert.equal(result.counts.attachments, 2);
      assert.equal(
        result.materialized_file_bytes,
        String(FILE_BODY.byteLength * 2),
      );
      assert.equal(result.expanded_bytes, expanded);
      assert.equal(result.knowledgeSources, 1);
      assert.equal(result.knowledgeChunks, 1);
      assert.deepEqual(result.dialogsByUtcMonth, {
        "2024-06": 1,
        "2026-10": 1,
      });
      assert.equal(Object.keys(result.counts).length, ENTITY_NAMES.length);
      for (const name of ENTITY_NAMES)
        assert.equal(typeof result.counts[name], "number");
      assert.deepEqual(result.preparation.siteIds, [SITE_A, SITE_B]);
      assert.deepEqual(result.preparation.fileSha256, [fileSha]);
      assert.equal(result.preparation.attachmentCount, 2);
      assert.equal(result.preparation.workspaceId, WS);
      assertNoSecrets(result);
    },
  );
});

test("missing conversation parent is a summary error after every entity is readable", async () => {
  const fileSha = sha256(FILE_BODY);
  const rows = coherentRows(fileSha);
  rows.messages[0]!.conversation_id = MISSING_CONV;
  await withReader(rows, [FILE], async (reader, archiveHash) => {
    const result = await validateArchive(reader, options(archiveHash));
    assert.equal(result.valid, false);
    assert.ok(
      result.errors.some(
        (issue) =>
          issue.code === ImportValidationCodes.missing_parent &&
          issue.entry === "entities/messages.ndjson" &&
          issue.line === 1,
      ),
    );
    assertNoSecrets(result);
  });
});

test("duplicate message id is reported even when source_ids lists two distinct ids", async () => {
  const fileSha = sha256(FILE_BODY);
  const rows = coherentRows(fileSha);
  rows.messages.push({ ...rows.messages[0]! });
  await withReader(
    rows,
    [FILE],
    async (reader, archiveHash) => {
      const result = await validateArchive(reader, options(archiveHash));
      assert.equal(result.valid, false);
      assert.ok(
        result.errors.some(
          (issue) =>
            issue.code === ImportValidationCodes.duplicate_identity &&
            issue.entry === "entities/messages.ndjson",
        ),
      );
      assertNoSecrets(result);
    },
    (manifest) => {
      manifest.source_ids.messages = [MESSAGE, MESSAGE_B];
    },
  );
});

test("duplicate composite conversation_tag identity is a summary error", async () => {
  const fileSha = sha256(FILE_BODY);
  const rows = coherentRows(fileSha);
  rows.conversation_tags.push({ ...rows.conversation_tags[0]! });
  await withReader(rows, [FILE], async (reader, archiveHash) => {
    const result = await validateArchive(reader, options(archiveHash));
    assert.equal(result.valid, false);
    assert.ok(
      result.errors.some(
        (issue) =>
          issue.code === ImportValidationCodes.duplicate_identity &&
          issue.entry === "entities/conversation_tags.ndjson" &&
          issue.line === 2,
      ),
    );
  });
});

test("attachment byte_size must match the physical file that was read", async () => {
  const fileSha = sha256(FILE_BODY);
  const rows = coherentRows(fileSha);
  rows.attachments[0]!.byte_size = FILE_BODY.byteLength + 1;
  await withReader(rows, [FILE], async (reader, archiveHash) => {
    const result = await validateArchive(reader, options(archiveHash));
    assert.equal(result.valid, false);
    assert.ok(
      result.errors.some(
        (issue) =>
          issue.code === ImportValidationCodes.attachment_bytes &&
          issue.entry === "entities/attachments.ndjson",
      ),
    );
    assertNoSecrets(result);
  });
});

test("UUID source_ids must equal the ids actually present in the entity stream", async () => {
  const fileSha = sha256(FILE_BODY);
  const rows = coherentRows(fileSha);
  rows.tags[0]!.id = "19191919-1919-4191-8191-191919191919";
  await withReader(
    rows,
    [FILE],
    async (reader, archiveHash) => {
      const result = await validateArchive(reader, options(archiveHash));
      assert.equal(result.valid, false);
      assert.ok(
        result.errors.some(
          (issue) =>
            issue.code === ImportValidationCodes.source_ids &&
            issue.entry === "entities/tags.ndjson" &&
            issue.line === 1,
        ),
      );
    },
    (manifest) => {
      manifest.source_ids.tags = [TAG];
    },
  );
});

test("a visitor site outside the selected scope is a safe parser scope error", async () => {
  const fileSha = sha256(FILE_BODY);
  const rows = coherentRows(fileSha);
  rows.visitors[0]!.site_id = OUTSIDE_SITE;
  await withReader(rows, [FILE], async (reader, archiveHash) => {
    const result = await validateArchive(reader, options(archiveHash));
    assert.equal(result.valid, false);
    assert.ok(
      result.errors.some(
        (issue) =>
          issue.code === "core_scope" &&
          issue.entry === "entities/visitors.ndjson" &&
          issue.line === 1,
      ),
    );
    assertNoSecrets(result);
  });
});

test("a file entry with no attachment reference is rejected", async () => {
  const fileSha = sha256(FILE_BODY);
  const extra = Buffer.from("zz");
  await withReader(
    coherentRows(fileSha),
    [FILE, { body: extra, mediaType: "application/octet-stream" }],
    async (reader, archiveHash) => {
      const result = await validateArchive(reader, options(archiveHash));
      assert.equal(result.valid, false);
      assert.ok(
        result.errors.some(
          (issue) =>
            issue.code === ImportValidationCodes.unreferenced_file &&
            issue.entry === `files/${sha256(extra)}`,
        ),
      );
    },
  );
});

test("maxRows stops a second historical actor before a successful summary", async () => {
  const rows = Object.fromEntries(
    ENTITY_NAMES.map((name) => [name, []]),
  ) as unknown as RowMap;
  rows.workspace.push({
    id: WS,
    name: "Acme",
    retention_days: 90,
    pending_retention_days: null,
    retention_delete_after: null,
    created_at: TS,
    updated_at: TS,
  });
  rows.historical_actors.push(
    { id: ACTOR, workspace_id: WS, display_name: "Pat" },
    {
      id: "1a1a1a1a-1a1a-41a1-81a1-1a1a1a1a1a1a",
      workspace_id: WS,
      display_name: "Sam",
    },
  );
  const manifest: ManifestV1 = {
    ...manifestFor(rows, []),
    scope: { site_ids: [] },
  };
  const buffers = new Map<EntityName, Buffer>([
    ["workspace", ndjson(rows.workspace)],
    ["historical_actors", ndjson(rows.historical_actors)],
  ]);
  const handle = writeArchive({
    manifest,
    openEntity: (name) => webStream(buffers.get(name) ?? Buffer.alloc(0)),
    openFile: () => webStream(Buffer.alloc(0)),
  });
  const parts: Buffer[] = [];
  const stream = handle.stream.getReader();
  for (;;) {
    const next = await stream.read();
    if (next.done) break;
    parts.push(Buffer.from(next.value));
  }
  const bytes = Buffer.concat(parts);
  const digest = sha256(bytes);
  assert.equal((await handle.completion).sha256, digest);
  const dir = await mkdtemp(join(tmpdir(), "import-validation-budget-"));
  try {
    const path = join(dir, "archive.zip");
    await writeFile(path, bytes);
    const actualReader = await openArchive({
      path,
      expectedArchiveHash: digest,
    });
    const opened: ArchiveReader = { ...actualReader };
    let closes = 0;
    const original = opened.close.bind(opened);
    opened.close = async () => {
      closes += 1;
      await original();
    };
    try {
      await assert.rejects(
        validateArchive(opened, options(digest, { maxRows: 1 })),
        (error: unknown) => {
          assertSafeThrown(error, ImportValidationCodes.row_budget);
          return true;
        },
      );
      assert.equal(closes, 1);
    } finally {
      if (closes === 0) await original();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("maxRows outside positive safe integers rejects before a summary", async () => {
  const fileSha = sha256(FILE_BODY);
  for (const maxRows of [0, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
    await withReader(
      coherentRows(fileSha),
      [FILE],
      async (reader, archiveHash, closes) => {
        await assert.rejects(
          validateArchive(reader, options(archiveHash, { maxRows })),
          (error: unknown) => {
            assertSafeThrown(error, ImportValidationCodes.max_rows);
            return true;
          },
        );
        assert.equal(closes(), 1);
      },
    );
  }
});

test("aborted validation still closes once and does not return a summary", async () => {
  const fileSha = sha256(FILE_BODY);
  const signal = new AbortController();
  signal.abort();
  await withReader(
    coherentRows(fileSha),
    [FILE],
    async (reader, archiveHash, closes) => {
      await assert.rejects(
        validateArchive(
          reader,
          options(archiveHash, { signal: signal.signal }),
        ),
        (error: unknown) => {
          assertSafeThrown(error, ImportValidationCodes.cancelled);
          return true;
        },
      );
      assert.equal(closes(), 1);
    },
  );
});

test("close failure is fatal, safe, and closes the owned reader once", async () => {
  const fileSha = sha256(FILE_BODY);
  await withReader(
    coherentRows(fileSha),
    [FILE],
    async (reader, archiveHash, closes) => {
      const original = reader.close.bind(reader);
      reader.close = async () => {
        await original();
        throw new Error("SECRET_CLOSE /tmp/spool");
      };
      const signal = new AbortController();
      signal.abort();
      await assert.rejects(
        validateArchive(
          reader,
          options(archiveHash, { signal: signal.signal }),
        ),
        (error: unknown) => {
          assertSafeThrown(error, ImportValidationCodes.close_failed);
          return true;
        },
      );
      assert.equal(closes(), 1);
    },
  );
});

test("abort while the owned reader closes cannot return a valid summary", async () => {
  await withReader(
    coherentRows(sha256(FILE_BODY)),
    [FILE],
    async (reader, archiveHash, closes) => {
      const controller = new AbortController();
      const close = reader.close.bind(reader);
      reader.close = async () => {
        await close();
        controller.abort();
      };
      await assert.rejects(
        validateArchive(
          reader,
          options(archiveHash, { signal: controller.signal }),
        ),
        (error: unknown) => {
          assertSafeThrown(error, ImportValidationCodes.cancelled);
          return true;
        },
      );
      assert.equal(closes(), 1);
    },
  );
});

test("historical assignee and audit actor references require inert actor rows", async () => {
  const rows = coherentRows(sha256(FILE_BODY));
  rows.historical_actors = [];
  await withReader(rows, [FILE], async (reader, archiveHash) => {
    const result = await validateArchive(reader, options(archiveHash));
    assert.equal(result.valid, false);
    assert.ok(
      result.errors.some(
        (issue) => issue.code === ImportValidationCodes.missing_parent,
      ),
    );
  });
});

test("a missing empty catalog entity is rejected by archive1.0 validation", async () => {
  const rows = coherentRows(sha256(FILE_BODY));
  rows.canned_replies = [];
  await withReader(
    rows,
    [FILE],
    async (reader, archiveHash) => {
      const result = await validateArchive(reader, options(archiveHash));
      assert.equal(result.valid, false);
    },
    (manifest) => {
      const mutable = manifest as unknown as {
        entities: ManifestV1["entities"];
        source_ids: Record<string, unknown>;
      };
      mutable.entities = manifest.entities.filter(
        (entity) => entity.name !== "canned_replies",
      );
      delete mutable.source_ids.canned_replies;
    },
  );
});

test("original Gregorian years0000 and0099 remain exact month measures", async () => {
  const rows = JSON.parse(
    JSON.stringify(coherentRows(sha256(FILE_BODY)))
      .replaceAll("2024-", "0000-")
      .replaceAll("2026-", "0099-"),
  ) as RowMap;
  await withReader(rows, [FILE], async (reader, archiveHash) => {
    const result = await validateArchive(reader, options(archiveHash));
    assert.equal(result.valid, true);
    assert.deepEqual(result.dialogsByUtcMonth, { "0000-06": 1, "0099-10": 1 });
  });
});
