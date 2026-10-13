import { createHash } from "node:crypto";
import { chmod, mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
import { PortabilityExportPublisher } from "../../packages/adapters/src/portability/export-publisher.js";
import { PortabilityExportStore } from "../../packages/adapters/src/portability/export-store.js";
import {
  CompositeStoragePort,
  PortabilitySpoolStorage,
} from "../../packages/adapters/src/storage/portability-spool.js";
import { openArchive } from "../../packages/adapters/src/portability/zip.js";
import {
  ENTITY_NAMES,
  type EntityName,
} from "../../packages/domain/src/portability/protocol/archive-types.js";
import {
  capture,
  pin,
  prepareExport,
  useFixture as withFixture,
  type Disposable,
  type Prepared,
} from "./helpers/export-publication-fixture.js";
import { scopedRootQuery } from "./helpers/export-provenance-fixture.js";
import type { FullCatalog } from "./helpers/export-full-catalog-fixture.js";

const PIN_ORIGIN = "00000000-0000-4000-8000-000000000001";
const PIN_LEDGER = "00000000-0000-4000-8000-000000000002";
const PIN_DIGEST = "22".repeat(32);
const EMPTY_SHA =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const BLOB = new TextEncoder().encode("blob");
const BLOB_SHA = createHash("sha256").update(BLOB).digest("hex");
const TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.(\d{1,6}))?Z$/;

type ReceiptEntity = {
  name: EntityName;
  count: number;
  scanned: number;
  bytes: string;
  sha256: string;
};

type StoredReceipt = {
  entities: ReceiptEntity[];
  total_line_bytes: string;
  total_unique_file_bytes: string;
};

type JobRow = {
  state: string;
  phase: string;
  temporary_byte_cap: string | null;
  snapshot_at: Date | null;
  archive_hash: string | null;
  verified: boolean;
};

type Harness = {
  db: Disposable;
  seeded: FullCatalog;
  prepared: Prepared;
  storage: CompositeStoragePort;
  store: PortabilityExportStore;
  publisher: PortabilityExportPublisher;
};

async function expectCode(
  run: () => Promise<unknown>,
  code: "EXPORT_INTEGRITY" | "EXPORT_CANCELLED",
): Promise<void> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code });
    return;
  }
  throw new Error(`expected ${code}`);
}

async function withHarness(
  run: (harness: Harness) => Promise<void>,
  options?: { heartbeatIntervalMs?: number; stopTimeoutMs?: number },
): Promise<void> {
  let directory: string | undefined;
  try {
    await withFixture(async (db, seeded) => {
      directory = await mkdtemp("/var/tmp/task14-helper-export-");
      await chmod(directory, 0o700);
      const primaryRoot = join(directory, "primary");
      const spoolRoot = join(directory, "spool");
      await mkdir(primaryRoot, { mode: 0o700 });
      await mkdir(spoolRoot, { mode: 0o700 });
      const storage = new CompositeStoragePort({
        primary: new LocalStorage(primaryRoot),
        spool: new PortabilitySpoolStorage({ root: spoolRoot }),
      });
      const prepared = await prepareExport(db, seeded);
      const store = new PortabilityExportStore(
        db.pool,
        db.jobs,
        prepared.quota,
        {
          hashingKey: "task14-export-publisher-hashing-key",
        },
      );
      const publisher = new PortabilityExportPublisher(storage, store, {
        originId: PIN_ORIGIN,
        appVersion: "stage2-export-publisher-test",
        heartbeatIntervalMs: options?.heartbeatIntervalMs ?? 5_000,
        stopTimeoutMs: options?.stopTimeoutMs ?? 5_000,
      });
      try {
        await run({ db, seeded, prepared, storage, store, publisher });
      } finally {
        await publisher.stop();
      }
    });
  } finally {
    if (directory !== undefined)
      await rm(directory, { recursive: true, force: true });
  }
}

async function seedAttachment(harness: Harness): Promise<void> {
  const updated = await scopedRootQuery(
    harness.db.root,
    harness.seeded.workspaceId,
    `UPDATE public.attachments
        SET sha256 = $3,
            byte_size = 4
      WHERE workspace_id = $1::uuid
        AND ready_key = $2`,
    [harness.seeded.workspaceId, harness.seeded.readyKey, BLOB_SHA],
  );
  expect(updated.rowCount).toBe(1);
  await harness.storage.put(harness.seeded.readyKey, BLOB, "text/plain");
}

async function pinAndCapture(
  harness: Harness,
): Promise<{ before: Date; after: Date }> {
  await pin(harness.prepared, null);
  return capture(harness.prepared);
}

async function receiptOf(harness: Harness): Promise<StoredReceipt> {
  const found = await scopedRootQuery<{ snapshot_receipt: StoredReceipt }>(
    harness.db.root,
    harness.seeded.workspaceId,
    `SELECT snapshot_receipt
       FROM public.portability_jobs
      WHERE id = $1::uuid
        AND workspace_id = $2::uuid`,
    [harness.seeded.jobId, harness.seeded.workspaceId],
  );
  expect(found.rows).toHaveLength(1);
  return found.rows[0]!.snapshot_receipt;
}

async function replaceReceipt(
  harness: Harness,
  receipt: StoredReceipt,
): Promise<void> {
  const updated = await scopedRootQuery(
    harness.db.root,
    harness.seeded.workspaceId,
    `UPDATE public.portability_jobs
        SET snapshot_receipt = $3::jsonb
      WHERE id = $1::uuid
        AND workspace_id = $2::uuid
        AND state = 'running'`,
    [harness.seeded.jobId, harness.seeded.workspaceId, JSON.stringify(receipt)],
  );
  expect(updated.rowCount).toBe(1);
}

async function jobOf(harness: Harness): Promise<JobRow> {
  const found = await scopedRootQuery<JobRow>(
    harness.db.root,
    harness.seeded.workspaceId,
    `SELECT state,
            phase,
            temporary_byte_cap::text AS temporary_byte_cap,
            snapshot_at,
            archive_hash,
            export_verified IS NOT NULL AS verified
       FROM public.portability_jobs
      WHERE id = $1::uuid
        AND workspace_id = $2::uuid`,
    [harness.seeded.jobId, harness.seeded.workspaceId],
  );
  expect(found.rows).toHaveLength(1);
  return found.rows[0]!;
}

async function provenanceCount(harness: Harness): Promise<number> {
  const found = await scopedRootQuery<{ n: number }>(
    harness.db.root,
    harness.seeded.workspaceId,
    `SELECT count(*)::integer AS n
       FROM public.portability_export_provenance
      WHERE artifact_id = $1::uuid
        AND workspace_id = $2::uuid`,
    [harness.seeded.jobId, harness.seeded.workspaceId],
  );
  return found.rows[0]!.n;
}

async function readyObjectCount(
  harness: Harness,
  objectKey?: string,
): Promise<number> {
  const found = await scopedRootQuery<{ n: number }>(
    harness.db.root,
    harness.seeded.workspaceId,
    `SELECT count(*)::integer AS n
       FROM public.portability_objects
      WHERE workspace_id = $1::uuid
        AND ($2::text IS NULL OR object_key = $2)
        AND ($3::uuid IS NULL OR job_id = $3::uuid)`,
    [
      harness.seeded.workspaceId,
      objectKey ?? null,
      objectKey === undefined ? harness.seeded.jobId : null,
    ],
  );
  return found.rows[0]!.n;
}

async function assertUnpublished(harness: Harness): Promise<void> {
  const job = await jobOf(harness);
  expect(job.state).not.toBe("completed");
  expect(job.phase).not.toBe("done");
  expect(job.verified).toBe(false);
  expect(job.archive_hash).toBeNull();
  expect(job.temporary_byte_cap).not.toBeNull();
  expect(BigInt(job.temporary_byte_cap ?? "0") > 0n).toBe(true);
  expect(await provenanceCount(harness)).toBe(0);
  expect(await readyObjectCount(harness)).toBe(0);
}

async function readEntry(
  reader: Awaited<ReturnType<typeof openArchive>>,
  name: string,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const part of reader.open(name)) parts.push(part);
  const bytes = new Uint8Array(
    parts.reduce((sum, part) => sum + part.byteLength, 0),
  );
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

function entryName(entry: { name: string }): string {
  return entry.name;
}

test("publishes the captured 22-entity snapshot and downloads the real archive", async () => {
  await withHarness(async (harness) => {
    await seedAttachment(harness);
    const window = await pinAndCapture(harness);
    const receipt = await receiptOf(harness);
    expect(receipt.entities.map((entity) => entity.name)).toEqual([
      ...ENTITY_NAMES,
    ]);
    expect(receipt.entities).toHaveLength(22);
    const attachments = receipt.entities.find(
      (entity) => entity.name === "attachments",
    );
    expect(attachments).toMatchObject({
      count: 1,
      bytes: expect.any(String),
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(attachments?.sha256).not.toBe(EMPTY_SHA);

    const published = await harness.publisher.publishCaptured({
      workspaceId: harness.seeded.workspaceId,
      jobId: harness.seeded.jobId,
      fence: harness.prepared.fence,
    });
    expect(published.jobId).toBe(harness.seeded.jobId);
    expect(published.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof published.bytes).toBe("bigint");
    expect(published.bytes > 0n).toBe(true);

    const proof = await harness.store.download(
      {
        workspaceId: harness.seeded.workspaceId,
        membershipId: harness.prepared.actor.membershipId,
        userId: harness.prepared.actor.userId,
      },
      harness.seeded.jobId,
    );
    expect(proof).toMatchObject({
      sha256: published.sha256,
      bytes: published.bytes,
      fence: harness.prepared.fence,
    });
    expect(proof.objectKey).toBe(
      `portability-spool/${harness.seeded.jobId}/${proof.objectKey.split("/").at(-1)}`,
    );
    expect(TS_RE.test(proof.expiresAt)).toBe(true);
    expect(Date.parse(proof.expiresAt) > Date.now()).toBe(true);

    const archivePath = await harness.storage.spool.pathForRead(
      proof.objectKey,
    );
    const archiveFile = await readFile(archivePath);
    expect(createHash("sha256").update(archiveFile).digest("hex")).toBe(
      published.sha256,
    );
    expect(BigInt(archiveFile.byteLength)).toBe(published.bytes);
    expect(proof.sha256).toBe(published.sha256);

    const reader = await openArchive({
      path: archivePath,
      expectedArchiveHash: published.sha256,
    });
    try {
      expect(reader.manifest.format).toBe("opensitechat.workspace");
      expect(reader.manifest.schema_version).toBe("1.0");
      expect(reader.manifest.archive_id).toBe(
        proof.objectKey.split("/").at(-1),
      );
      expect(reader.manifest.source_app_version).toBe(
        "stage2-export-publisher-test",
      );
      expect(TS_RE.test(reader.manifest.created_at)).toBe(true);
      expect(TS_RE.test(reader.manifest.source.snapshot_at)).toBe(true);
      const snapshotAt = new Date(reader.manifest.source.snapshot_at).getTime();
      expect(snapshotAt).toBeGreaterThanOrEqual(window.before.getTime());
      expect(snapshotAt).toBeLessThanOrEqual(window.after.getTime());
      const job = await jobOf(harness);
      expect(job.state).toBe("completed");
      expect(job.phase).toBe("done");
      expect(job.snapshot_at).not.toBeNull();
      expect(new Date(job.snapshot_at as Date).getTime()).toBe(snapshotAt);
      expect(reader.manifest.source).toMatchObject({
        workspace_id: harness.seeded.workspaceId,
        origin_id: PIN_ORIGIN,
        ledger_id: PIN_LEDGER,
        journal_head: { cursor: "0", digest: PIN_DIGEST },
      });
      expect(reader.manifest.scope.site_ids).toEqual([harness.seeded.siteId]);
      expect(reader.manifest.entities.map((entity) => entity.name)).toEqual([
        ...ENTITY_NAMES,
      ]);
      expect(reader.manifest.files).toEqual([
        expect.objectContaining({
          sha256: BLOB_SHA,
          bytes: "4",
          media_type: "text/plain",
        }),
      ]);
      expect(reader.manifest.source_ids.messages).toEqual([
        harness.seeded.messageId,
      ]);
      expect(reader.manifest.source_ids.attachments).toHaveLength(1);

      const names = reader.entries.map((entry) => entryName(entry));
      expect(names).toContain("manifest.json");
      expect(new Set(names).size).toBe(names.length);
      const manifestEntry = reader.entries.find(
        (entry) => entryName(entry) === "manifest.json",
      );
      expect((manifestEntry?.expandedBytes ?? 0n) > 0n).toBe(true);
      const entityBodies = new Map<string, Uint8Array>();
      for (const entity of receipt.entities) {
        const name = `entities/${entity.name}.ndjson`;
        expect(names).toContain(name);
        const body = await readEntry(reader, name);
        entityBodies.set(name, body);
        expect(BigInt(body.byteLength)).toBe(BigInt(entity.bytes));
        expect(createHash("sha256").update(body).digest("hex")).toBe(
          entity.sha256,
        );
        if (entity.count === 0) expect(body.byteLength).toBe(0);
        else expect(body.byteLength).toBeGreaterThan(0);
        const manifestEntity = reader.manifest.entities.find(
          (item) => item.name === entity.name,
        );
        expect(manifestEntity).toMatchObject({
          count: entity.count,
          bytes: entity.bytes,
          sha256: entity.sha256,
        });
      }
      const fileBody = await readEntry(reader, `files/${BLOB_SHA}`);
      expect(fileBody).toEqual(BLOB);
      const attachmentBody = entityBodies.get("entities/attachments.ndjson");
      if (attachmentBody === undefined)
        throw new Error("attachments entry was not read");
      const attachmentLine = JSON.parse(
        new TextDecoder().decode(attachmentBody).trim(),
      ) as {
        id: string;
        sha256: string;
        byte_size: number;
      };
      expect(attachmentLine.sha256).toBe(BLOB_SHA);
      expect(attachmentLine.byte_size).toBe(4);
      expect(reader.manifest.source_ids.attachments).toEqual([
        attachmentLine.id,
      ]);
    } finally {
      await reader.close();
    }

    expect(await provenanceCount(harness)).toBe(1);
    const provenance = await scopedRootQuery<{
      archive_hash: string;
      source_origin_id: string;
      source_ledger_id: string;
      source_gate_id: string | null;
      through_digest: string;
    }>(
      harness.db.root,
      harness.seeded.workspaceId,
      `SELECT archive_hash, source_origin_id::text, source_ledger_id::text, source_gate_id::text, through_digest
         FROM public.portability_export_provenance
        WHERE artifact_id = $1::uuid
          AND workspace_id = $2::uuid`,
      [harness.seeded.jobId, harness.seeded.workspaceId],
    );
    expect(provenance.rows[0]!).toMatchObject({
      archive_hash: published.sha256,
      source_origin_id: PIN_ORIGIN,
      source_ledger_id: PIN_LEDGER,
      source_gate_id: null,
      through_digest: PIN_DIGEST,
    });

    const primary = await readStream(
      await harness.storage.open(harness.seeded.readyKey),
    );
    expect(primary).toEqual(BLOB);
    expect(await readyObjectCount(harness, harness.seeded.readyKey)).toBe(0);
  });
}, 120_000);

test.each([
  {
    label: "entity digest",
    patch(entities: ReceiptEntity[]) {
      const entity = entities.find((item) => item.count > 0);
      if (entity === undefined)
        throw new Error("captured snapshot has no entity rows");
      entity.sha256 = "ab".repeat(32);
    },
  },
  {
    label: "entity bytes",
    patch(entities: ReceiptEntity[]) {
      const entity = entities.find((item) => item.count > 0);
      if (entity === undefined)
        throw new Error("captured snapshot has no entity rows");
      entity.bytes = entity.bytes === "1" ? "2" : "1";
    },
  },
  {
    label: "entity count",
    patch(entities: ReceiptEntity[]) {
      const entity = entities.find((item) => item.count > 0);
      if (entity === undefined)
        throw new Error("captured snapshot has no entity rows");
      entity.count += 1;
    },
  },
])(
  "rejects a stored snapshot receipt with a wrong $label and leaves the job unpublished",
  async ({ patch }) => {
    await withHarness(async (harness) => {
      await seedAttachment(harness);
      await pinAndCapture(harness);
      const receipt = await receiptOf(harness);
      expect(receipt.entities).toHaveLength(22);
      const before = receipt.entities.find((entity) => entity.count > 0);
      expect(before?.sha256).toMatch(/^[0-9a-f]{64}$/);
      patch(receipt.entities);
      await replaceReceipt(harness, receipt);
      await expectCode(
        () =>
          harness.publisher.publishCaptured({
            workspaceId: harness.seeded.workspaceId,
            jobId: harness.seeded.jobId,
            fence: harness.prepared.fence,
          }),
        "EXPORT_INTEGRITY",
      );
      await assertUnpublished(harness);
    });
  },
  120_000,
);

test("publishes a real zero-row canned_replies entity file", async () => {
  await withHarness(async (harness) => {
    const removed = await scopedRootQuery(
      harness.db.root,
      harness.seeded.workspaceId,
      `DELETE FROM public.canned_replies WHERE workspace_id = $1::uuid`,
      [harness.seeded.workspaceId],
    );
    expect(Number(removed.rowCount) >= 1).toBe(true);
    await seedAttachment(harness);
    await pinAndCapture(harness);
    const receipt = await receiptOf(harness);
    expect(
      receipt.entities.find((entity) => entity.name === "canned_replies"),
    ).toEqual({
      name: "canned_replies",
      count: 0,
      scanned: 0,
      bytes: "0",
      sha256: EMPTY_SHA,
    });
    const published = await harness.publisher.publishCaptured({
      workspaceId: harness.seeded.workspaceId,
      jobId: harness.seeded.jobId,
      fence: harness.prepared.fence,
    });
    const proof = await harness.store.download(
      {
        workspaceId: harness.seeded.workspaceId,
        membershipId: harness.prepared.actor.membershipId,
        userId: harness.prepared.actor.userId,
      },
      harness.seeded.jobId,
    );
    const archivePath = await harness.storage.spool.pathForRead(
      proof.objectKey,
    );
    const reader = await openArchive({
      path: archivePath,
      expectedArchiveHash: published.sha256,
    });
    try {
      const empty = await readEntry(reader, "entities/canned_replies.ndjson");
      expect(empty.byteLength).toBe(0);
      expect(
        reader.manifest.entities.find(
          (entity) => entity.name === "canned_replies",
        ),
      ).toMatchObject({
        count: 0,
        bytes: "0",
        sha256: EMPTY_SHA,
      });
      expect(reader.entries.map((entry) => entryName(entry))).toContain(
        "entities/canned_replies.ndjson",
      );
    } finally {
      await reader.close();
    }
  });
}, 120_000);

test("rejects a nonempty digest on the empty canned_replies entity", async () => {
  await withHarness(async (harness) => {
    await scopedRootQuery(
      harness.db.root,
      harness.seeded.workspaceId,
      `DELETE FROM public.canned_replies WHERE workspace_id = $1::uuid`,
      [harness.seeded.workspaceId],
    );
    await seedAttachment(harness);
    await pinAndCapture(harness);
    const receipt = await receiptOf(harness);
    const empty = receipt.entities.find(
      (entity) => entity.name === "canned_replies",
    );
    expect(empty).toMatchObject({ count: 0, bytes: "0", sha256: EMPTY_SHA });
    if (empty === undefined) throw new Error("canned_replies receipt missing");
    empty.sha256 = "ab".repeat(32);
    await replaceReceipt(harness, receipt);
    await expectCode(
      () =>
        harness.publisher.publishCaptured({
          workspaceId: harness.seeded.workspaceId,
          jobId: harness.seeded.jobId,
          fence: harness.prepared.fence,
        }),
      "EXPORT_INTEGRITY",
    );
    await assertUnpublished(harness);
  });
}, 120_000);

test("rejects a staged message body that no longer matches its row hash", async () => {
  await withHarness(async (harness) => {
    await seedAttachment(harness);
    await pinAndCapture(harness);
    const before = await scopedRootQuery<{
      row_sha256: string;
      row_bytes: number;
      body: string;
    }>(
      harness.db.root,
      harness.seeded.workspaceId,
      `SELECT row_sha256, row_bytes, payload->>'body' AS body
         FROM public.portability_rows
        WHERE job_id = $1::uuid
          AND workspace_id = $2::uuid
          AND entity = 'messages'
          AND source_id = $3`,
      [
        harness.seeded.jobId,
        harness.seeded.workspaceId,
        harness.seeded.messageId,
      ],
    );
    expect(before.rows).toHaveLength(1);
    expect(before.rows[0]!.body).not.toBe("corrupted");
    const updated = await scopedRootQuery(
      harness.db.root,
      harness.seeded.workspaceId,
      `UPDATE public.portability_rows
          SET payload = jsonb_set(payload, '{body}', to_jsonb('corrupted'::text))
        WHERE job_id = $1::uuid
          AND workspace_id = $2::uuid
          AND entity = 'messages'
          AND source_id = $3
          AND row_sha256 = $4
          AND row_bytes = $5`,
      [
        harness.seeded.jobId,
        harness.seeded.workspaceId,
        harness.seeded.messageId,
        before.rows[0]!.row_sha256,
        before.rows[0]!.row_bytes,
      ],
    );
    expect(updated.rowCount).toBe(1);
    const after = await scopedRootQuery<{
      row_sha256: string;
      row_bytes: number;
      body: string;
    }>(
      harness.db.root,
      harness.seeded.workspaceId,
      `SELECT row_sha256, row_bytes, payload->>'body' AS body
         FROM public.portability_rows
        WHERE job_id = $1::uuid
          AND entity = 'messages'
          AND source_id = $2`,
      [harness.seeded.jobId, harness.seeded.messageId],
    );
    expect(after.rows[0]!).toMatchObject({
      row_sha256: before.rows[0]!.row_sha256,
      row_bytes: before.rows[0]!.row_bytes,
      body: "corrupted",
    });
    await expectCode(
      () =>
        harness.publisher.publishCaptured({
          workspaceId: harness.seeded.workspaceId,
          jobId: harness.seeded.jobId,
          fence: harness.prepared.fence,
        }),
      "EXPORT_INTEGRITY",
    );
    await assertUnpublished(harness);
  });
}, 120_000);

test("rejects a primary attachment whose bytes no longer match the snapshot and keeps the object", async () => {
  await withHarness(async (harness) => {
    await seedAttachment(harness);
    await pinAndCapture(harness);
    const tampered = new TextEncoder().encode("nope");
    expect(createHash("sha256").update(tampered).digest("hex")).not.toBe(
      BLOB_SHA,
    );
    await harness.storage.put(harness.seeded.readyKey, tampered, "text/plain");
    await expectCode(
      () =>
        harness.publisher.publishCaptured({
          workspaceId: harness.seeded.workspaceId,
          jobId: harness.seeded.jobId,
          fence: harness.prepared.fence,
        }),
      "EXPORT_INTEGRITY",
    );
    await assertUnpublished(harness);
    const stillThere = await readStream(
      await harness.storage.open(harness.seeded.readyKey),
    );
    expect(stillThere).toEqual(tampered);
    expect(await readyObjectCount(harness, harness.seeded.readyKey)).toBe(0);
  });
}, 120_000);

test("rejects an already aborted signal without completing the export", async () => {
  await withHarness(async (harness) => {
    await seedAttachment(harness);
    await pinAndCapture(harness);
    const signal = AbortSignal.abort();
    await expectCode(
      () =>
        harness.publisher.publishCaptured(
          {
            workspaceId: harness.seeded.workspaceId,
            jobId: harness.seeded.jobId,
            fence: harness.prepared.fence,
          },
          { signal },
        ),
      "EXPORT_CANCELLED",
    );
    const stopped = await harness.publisher.stop();
    expect(stopped).toBeUndefined();
    await assertUnpublished(harness);
  });
}, 120_000);

function gate(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function rejectAfter(ms: number): Promise<never> {
  return new Promise((_, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          Object.assign(new Error("EXPORT_GATE_TIMEOUT"), {
            code: "EXPORT_GATE_TIMEOUT",
          }),
        ),
      ms,
    );
    timer.unref?.();
  });
}

test("settles an immediate spool put failure without an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => {
    unhandled.push(error);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    await withHarness(async (harness) => {
      await seedAttachment(harness);
      await pinAndCapture(harness);
      harness.storage.putStream = () =>
        Promise.reject(
          Object.assign(new Error("EXPORT_IO_FAILED"), {
            code: "EXPORT_IO_FAILED",
          }),
        );
      const outcome = await Promise.race([
        harness.publisher
          .publishCaptured({
            workspaceId: harness.seeded.workspaceId,
            jobId: harness.seeded.jobId,
            fence: harness.prepared.fence,
          })
          .then(
            () => "resolved" as const,
            (error: unknown) => error,
          ),
        rejectAfter(5_000),
      ]);
      expect(outcome).toMatchObject({ code: "EXPORT_IO_FAILED" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
      const job = await jobOf(harness);
      expect(job.state).toBe("cleaning");
      expect(job.phase).toBe("cleanup");
      expect(job.archive_hash).toBeNull();
      expect(BigInt(job.temporary_byte_cap ?? "0") > 0n).toBe(true);
      expect(await provenanceCount(harness)).toBe(0);
      const writers = await scopedRootQuery<{ state: string }>(
        harness.db.root,
        harness.seeded.workspaceId,
        `SELECT state FROM public.portability_writers WHERE job_id = $1::uuid AND workspace_id = $2::uuid`,
        [harness.seeded.jobId, harness.seeded.workspaceId],
      );
      expect(writers.rows.map((row) => row.state)).toEqual(["settled"]);
      const objects = await scopedRootQuery<{ state: string }>(
        harness.db.root,
        harness.seeded.workspaceId,
        `SELECT state FROM public.portability_objects WHERE job_id = $1::uuid AND workspace_id = $2::uuid`,
        [harness.seeded.jobId, harness.seeded.workspaceId],
      );
      expect(objects.rows.length).toBeGreaterThan(0);
      expect(objects.rows.every((row) => row.state === "deleting")).toBe(true);
      expect(
        await readStream(await harness.storage.open(harness.seeded.readyKey)),
      ).toEqual(BLOB);
    });
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}, 120_000);

test("stop stays pending while a heartbeat query is still held", async () => {
  await withHarness(
    async (harness) => {
      await seedAttachment(harness);
      await pinAndCapture(harness);
      const heartbeat = gate();
      const readHold = gate();
      const entered = gate();
      const beats: Promise<unknown>[] = [];
      const originalHeartbeat = harness.store.heartbeat.bind(harness.store);
      harness.store.heartbeat = (scope) => {
        const pending = (async () => {
          entered.resolve();
          await heartbeat.promise;
          return originalHeartbeat(scope);
        })();
        beats.push(pending);
        return pending;
      };
      const originalOpen = harness.storage.open.bind(harness.storage);
      let held = false;
      harness.storage.open = async (key, options) => {
        if (!held && key === harness.seeded.readyKey) {
          held = true;
          await Promise.race([
            readHold.promise,
            new Promise((_resolve, reject) => {
              if (options?.signal?.aborted)
                reject(
                  Object.assign(new Error("AbortError"), {
                    name: "AbortError",
                  }),
                );
              else
                options?.signal?.addEventListener(
                  "abort",
                  () =>
                    reject(
                      Object.assign(new Error("AbortError"), {
                        name: "AbortError",
                      }),
                    ),
                  { once: true },
                );
            }),
          ]);
        }
        return originalOpen(key, options);
      };
      const published = harness.publisher
        .publishCaptured({
          workspaceId: harness.seeded.workspaceId,
          jobId: harness.seeded.jobId,
          fence: harness.prepared.fence,
        })
        .then(
          () => "resolved" as const,
          (error: unknown) => error,
        );
      try {
        await Promise.race([entered.promise, rejectAfter(5_000)]);
        const stopped = await Promise.race([
          harness.publisher.stop().then(
            () => "resolved" as const,
            (error: unknown) => error,
          ),
          rejectAfter(500),
        ]);
        expect(stopped).toMatchObject({ code: "EXPORT_STOP_PENDING" });
        readHold.resolve();
        const publishResult = await Promise.race([
          published,
          rejectAfter(8_000),
        ]);
        expect(publishResult).toMatchObject({
          code: expect.stringMatching(/^EXPORT_/),
        });
        const stillPending = await Promise.race([
          harness.publisher.stop().then(
            () => "resolved" as const,
            (error: unknown) => error,
          ),
          rejectAfter(500),
        ]);
        expect(stillPending).toMatchObject({ code: "EXPORT_STOP_PENDING" });
      } finally {
        readHold.resolve();
        heartbeat.resolve();
        await Promise.allSettled(beats);
      }
    },
    { heartbeatIntervalMs: 250, stopTimeoutMs: 250 },
  );
}, 120_000);

test("cancels when the caller aborts after quota commit and before publish", async () => {
  await withHarness(async (harness) => {
    await seedAttachment(harness);
    await pinAndCapture(harness);
    const controller = new AbortController();
    const quota = harness.prepared.quota as typeof harness.prepared.quota & {
      commit: typeof harness.prepared.quota.commit;
    };
    const originalCommit = quota.commit.bind(quota);
    quota.commit = async (tx, input) => {
      await originalCommit(tx, input);
      controller.abort();
    };
    await expectCode(
      () =>
        harness.publisher.publishCaptured(
          {
            workspaceId: harness.seeded.workspaceId,
            jobId: harness.seeded.jobId,
            fence: harness.prepared.fence,
          },
          { signal: controller.signal },
        ),
      "EXPORT_CANCELLED",
    );
    const job = await scopedRootQuery<{
      quota_state: string | null;
      temporary_byte_cap: string | null;
      state: string;
    }>(
      harness.db.root,
      harness.seeded.workspaceId,
      `SELECT protocol_quota->>'state' AS quota_state,
              temporary_byte_cap::text AS temporary_byte_cap,
              state
         FROM public.portability_jobs
        WHERE id = $1::uuid AND workspace_id = $2::uuid`,
      [harness.seeded.jobId, harness.seeded.workspaceId],
    );
    expect(job.rows[0]?.state).not.toBe("completed");
    expect(job.rows[0]?.quota_state).toBe("reserved");
    expect(BigInt(job.rows[0]?.temporary_byte_cap ?? "0") > 0n).toBe(true);
    expect(await provenanceCount(harness)).toBe(0);
    const objects = await scopedRootQuery<{ state: string }>(
      harness.db.root,
      harness.seeded.workspaceId,
      `SELECT state FROM public.portability_objects WHERE job_id = $1::uuid AND workspace_id = $2::uuid`,
      [harness.seeded.jobId, harness.seeded.workspaceId],
    );
    expect(objects.rows.some((row) => row.state === "ready")).toBe(false);
    expect(objects.rows.every((row) => row.state === "deleting")).toBe(true);
  });
}, 120_000);

test("publishes one file when two ready attachments share the blob and a dotted key", async () => {
  await withHarness(async (harness) => {
    await seedAttachment(harness);
    const dottedKey = "ready/a..b";
    const inserted = await scopedRootQuery(
      harness.db.root,
      harness.seeded.workspaceId,
      `INSERT INTO public.attachments (
         workspace_id, site_id, visitor_id, uploader_scope, conversation_id, message_id, ordinal,
         state, declared_mime, mime, filename, quarantine_key, ready_key, sha256, byte_size
       )
       SELECT workspace_id, site_id, visitor_id, uploader_scope, conversation_id, message_id, 1,
              state, declared_mime, mime, filename, 'quarantine/a..b', $3, sha256, byte_size
         FROM public.attachments
        WHERE workspace_id = $1::uuid
          AND ready_key = $2`,
      [harness.seeded.workspaceId, harness.seeded.readyKey, dottedKey],
    );
    expect(inserted.rowCount).toBe(1);
    await harness.storage.put(dottedKey, BLOB, "text/plain");
    await pinAndCapture(harness);
    const published = await harness.publisher.publishCaptured({
      workspaceId: harness.seeded.workspaceId,
      jobId: harness.seeded.jobId,
      fence: harness.prepared.fence,
    });
    const proof = await harness.store.download(
      {
        workspaceId: harness.seeded.workspaceId,
        membershipId: harness.prepared.actor.membershipId,
        userId: harness.prepared.actor.userId,
      },
      harness.seeded.jobId,
    );
    const reader = await openArchive({
      path: await harness.storage.spool.pathForRead(proof.objectKey),
      expectedArchiveHash: published.sha256,
    });
    try {
      expect(reader.manifest.files).toEqual([
        expect.objectContaining({
          sha256: BLOB_SHA,
          bytes: "4",
          media_type: "text/plain",
        }),
      ]);
      const attachments = reader.manifest.entities.find(
        (entity) => entity.name === "attachments",
      );
      expect(attachments).toMatchObject({ count: 2 });
      const body = await readEntry(reader, "entities/attachments.ndjson");
      const lines = new TextDecoder().decode(body).trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(
        lines.map(
          (line) => JSON.parse(line) as { sha256: string; byte_size: number },
        ),
      ).toEqual([
        expect.objectContaining({ sha256: BLOB_SHA, byte_size: 4 }),
        expect.objectContaining({ sha256: BLOB_SHA, byte_size: 4 }),
      ]);
      expect(await readEntry(reader, `files/${BLOB_SHA}`)).toEqual(BLOB);
    } finally {
      await reader.close();
    }
    expect(
      await readStream(await harness.storage.open(harness.seeded.readyKey)),
    ).toEqual(BLOB);
    expect(await readStream(await harness.storage.open(dottedKey))).toEqual(
      BLOB,
    );
  });
}, 120_000);

async function readStream(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      parts.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(
    parts.reduce((sum, part) => sum + part.byteLength, 0),
  );
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

test("snapshot context preserves the exact PostgreSQL microsecond instant", async () => {
  await withHarness(async (harness) => {
    await seedAttachment(harness);
    await pinAndCapture(harness);
    const exact = await scopedRootQuery<{ stamp: string }>(
      harness.db.root,
      harness.seeded.workspaceId,
      `SELECT to_char(snapshot_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp FROM public.portability_jobs WHERE id=$1::uuid AND workspace_id=$2::uuid`,
      [harness.seeded.jobId, harness.seeded.workspaceId],
    );
    const context = await harness.store.context({
      workspaceId: harness.seeded.workspaceId,
      jobId: harness.seeded.jobId,
      fence: harness.prepared.fence,
    });
    expect(context.snapshotAt).toBe(exact.rows[0]!.stamp);
  });
});

test.each(["recover", "corrupt", "cancel", "remove-admin"] as const)(
  "verified export recovery after a publication crash: %s",
  async (scenario) => {
    await withHarness(async (harness) => {
      await seedAttachment(harness);
      await pinAndCapture(harness);
      const scope = {
        workspaceId: harness.seeded.workspaceId,
        jobId: harness.seeded.jobId,
        fence: harness.prepared.fence,
      };
      const originalCommit = harness.prepared.quota.commit;
      const originalFail = harness.store.fail;
      harness.prepared.quota.commit = async () => {
        throw new Error("simulated process loss before publication");
      };
      harness.store.fail = async () => {};
      try {
        await expect(
          harness.publisher.publishCaptured(scope),
        ).rejects.toMatchObject({ code: "EXPORT_IO_FAILED" });
      } finally {
        harness.prepared.quota.commit = originalCommit;
        harness.store.fail = originalFail;
      }
      const before = await scopedRootQuery<{
        export_verified: { object_id: string; hash: string };
      }>(
        harness.db.root,
        scope.workspaceId,
        "SELECT export_verified FROM public.portability_jobs WHERE id=$1::uuid AND workspace_id=$2::uuid",
        [scope.jobId, scope.workspaceId],
      );
      expect(before.rows[0]!.export_verified).not.toBeNull();
      await scopedRootQuery(
        harness.db.root,
        scope.workspaceId,
        "UPDATE public.portability_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1::uuid AND workspace_id=$2::uuid",
        [scope.jobId, scope.workspaceId],
      );
      const claimed = await harness.db.jobs.query<{
        workspace_id: string;
        id: string;
        fence: number;
      }>("SELECT * FROM public.claim_portability_job()");
      expect(claimed.rows).toHaveLength(1);
      expect(claimed.rows[0]!.id).toBe(scope.jobId);
      const recovered = { ...scope, fence: claimed.rows[0]!.fence };
      expect(recovered.fence).toBeGreaterThan(scope.fence);
      const actor = {
        workspaceId: scope.workspaceId,
        membershipId: harness.prepared.actor.membershipId,
        userId: harness.prepared.actor.userId,
      };
      if (scenario === "corrupt") {
        await harness.storage.put(
          `portability-spool/${scope.jobId}/${before.rows[0]!.export_verified.object_id}`,
          new Uint8Array([1, 2, 3]),
          "application/zip",
        );
      } else if (scenario === "cancel") {
        await withTenant(harness.db.pool, scope.workspaceId, (tx) =>
          tx.query(
            "SELECT public.portability_cancel_export($1::uuid,$2::uuid,$3::text)",
            [scope.jobId, actor.membershipId, actor.userId],
          ),
        );
      } else if (scenario === "remove-admin") {
        await scopedRootQuery(
          harness.db.root,
          scope.workspaceId,
          "UPDATE public.memberships SET role='agent' WHERE workspace_id=$1::uuid AND id=$2::uuid",
          [scope.workspaceId, actor.membershipId],
        );
      }
      if (scenario !== "recover") {
        await expect(
          harness.publisher.publishCaptured(recovered),
        ).rejects.toMatchObject({
          code:
            scenario === "corrupt" ? "EXPORT_INTEGRITY" : "EXPORT_LEASE_LOST",
        });
        await expect(
          harness.store.download(actor, scope.jobId),
        ).rejects.toBeInstanceOf(Error);
        expect((await jobOf(harness)).state).not.toBe("completed");
        expect(await provenanceCount(harness)).toBe(0);
        return;
      }
      const result = await harness.publisher.publishCaptured(recovered);
      expect(result.sha256).toBe(before.rows[0]!.export_verified.hash);
      const proof = await harness.store.download(
        {
          workspaceId: scope.workspaceId,
          membershipId: harness.prepared.actor.membershipId,
          userId: harness.prepared.actor.userId,
        },
        scope.jobId,
      );
      expect(proof.objectKey).toBe(
        `portability-spool/${scope.jobId}/${before.rows[0]!.export_verified.object_id}`,
      );
      expect(await readyObjectCount(harness)).toBe(1);
      expect((await jobOf(harness)).state).toBe("completed");
      await expect(
        harness.publisher.publishCaptured(scope),
      ).rejects.toMatchObject({ code: "EXPORT_LEASE_LOST" });
    });
  },
);
