/** Actual export ZIP, upload, validation and staging. SQL boundary fixture only;
 * source runtime/journal authority verification belongs to the runner fixture. */
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, chmod, rm } from "node:fs/promises";
import { expect } from "vitest";
import { withTenant } from "../../../packages/db/src/tenant-transaction.js";
import { LocalStorage } from "../../../packages/adapters/src/storage/local.js";
import {
  CompositeStoragePort,
  PortabilitySpoolStorage,
} from "../../../packages/adapters/src/storage/portability-spool.js";
import { PortabilityExportStore } from "../../../packages/adapters/src/portability/export-store.js";
import { PortabilityExportPublisher } from "../../../packages/adapters/src/portability/export-publisher.js";
import {
  PortabilityUploadStore,
  uploadRequesterHash,
} from "../../../packages/adapters/src/portability/upload-store.js";
import { UploadService } from "../../../packages/domain/src/portability/upload-service.js";
import { openArchive } from "../../../packages/adapters/src/portability/zip.js";
import { validateArchive } from "../../../packages/domain/src/portability/import-validation.js";
import {
  ENTITY_NAMES,
  type EntityName,
} from "../../../packages/domain/src/portability/protocol/archive-types.js";
import {
  prepareExport,
  pin,
  capture,
  useFixture as withExportFixture,
} from "../helpers/export-publication-fixture.js";
import { scopedRootQuery } from "../helpers/export-provenance-fixture.js";
import { sqlValidationResult } from "../helpers/import-validation-fixture.js";
import {
  loadActor,
  quota,
  applyImportAdmission,
  importDimensions,
  requestValidation,
  claimJob,
  completeValidation,
  type Db,
} from "./fixture.js";
import { PortabilityExportSnapshotStore } from "../../../packages/adapters/src/portability/export-snapshot-store.js";
import { EXPORT_ARCHIVE_BUDGET } from "../../../packages/domain/src/portability/export-snapshot.js";
type Options = {
  headroom?: number;
  blob?: Buffer;
  prepareOnly?: boolean;
  source?: {
    originId: string;
    ledgerId: string;
    requiredFrom: string;
    head: { cursor: string; digest: string };
    stopBeforeCapture(): Promise<void>;
  };
};
const ORIGIN = "00000000-0000-4000-8000-000000000001";
export const BLOB = Buffer.from("blob");
export const BLOB_HASH = createHash("sha256").update(BLOB).digest("hex");
export async function withFullCatalog(
  run: (f: Awaited<ReturnType<typeof create>>) => Promise<void>,
  options?: Options,
) {
  let directory: string | undefined;
  const stops: { stop(): Promise<void> }[] = [];
  try {
    await withExportFixture(async (db, seeded) => {
      directory = await mkdtemp("/var/tmp/task14-helper-import-full-");
      await chmod(directory, 0o700);
      try {
        await run(await create(db, seeded, directory, stops, options));
      } finally {
        for (const s of stops.reverse()) await s.stop();
      }
    });
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
async function create(
  db: Db,
  seeded: Parameters<typeof prepareExport>[1],
  directory: string,
  stops: { stop(): Promise<void> }[],
  options?: Options,
) {
  const blob = options?.blob ?? BLOB;
  const blobHash = createHash("sha256").update(blob).digest("hex");
  await applyImportAdmission(db);
  const storage = new CompositeStoragePort({
    primary: new LocalStorage(`${directory}/primary`),
    spool: new PortabilitySpoolStorage({ root: `${directory}/spool` }),
  });
  const prepared = await prepareExport(db, seeded);
  const store = new PortabilityExportStore(db.pool, db.jobs, quota, {
    hashingKey: db.config.hashingKey,
  });
  const publisher = new PortabilityExportPublisher(storage, store, {
    originId: options?.source?.originId ?? ORIGIN,
    appVersion: "import-core-test",
    heartbeatIntervalMs: 5000,
    stopTimeoutMs: 5000,
  });
  stops.push(publisher);
  await scopedRootQuery(
    db.root,
    seeded.workspaceId,
    "UPDATE attachments SET sha256=$3,byte_size=$4 WHERE workspace_id=$1 AND ready_key=$2",
    [seeded.workspaceId, seeded.readyKey, blobHash, blob.length],
  );
  await storage.put(seeded.readyKey, blob, "text/plain");
  await scopedRootQuery(
    db.root,
    seeded.workspaceId,
    "UPDATE conversations SET assignee_id=$2,created_at='0001-02-29 12:34:56.123456+00 BC'::timestamptz WHERE workspace_id=$1",
    [seeded.workspaceId, prepared.actor.membershipId],
  );
  if (options?.source) {
    const source = options.source;
    await source.stopBeforeCapture();
    await withTenant(db.jobs, seeded.workspaceId, (tx) =>
      tx.query(
        "SELECT public.portability_export_pin_source($1,$2,$3,$4,$5,$6,$7,$8)",
        [
          seeded.jobId,
          prepared.fence,
          source.originId,
          source.ledgerId,
          source.requiredFrom,
          source.head.cursor,
          source.head.digest,
          null,
        ],
      ),
    );
    await new PortabilityExportSnapshotStore(db.jobs).capture({
      jobId: seeded.jobId,
      fence: prepared.fence,
      workspaceId: seeded.workspaceId,
      siteIds: [seeded.siteId],
      entities: [...ENTITY_NAMES],
      limits: {
        statementTimeoutMs: 10000,
        jobTimeoutMs: 10000,
        maxRows: 1000,
        maxArchiveBytes: EXPORT_ARCHIVE_BUDGET,
      },
      journalClaim: { ...source.head, sampledOutsideTransaction: true },
      operator: {
        originId: source.originId,
        ledgerId: source.ledgerId,
        privacyEpoch: "0",
      },
    });
  } else {
    await pin(prepared, null);
    await capture(prepared);
  }
  const published = await publisher.publishCaptured({
    workspaceId: seeded.workspaceId,
    jobId: seeded.jobId,
    fence: prepared.fence,
  });
  const download = await store.download(
    { workspaceId: seeded.workspaceId, ...prepared.actor },
    seeded.jobId,
  );
  const actor = await loadActor(db);
  const admin = await loadActor(db, "admin", actor.workspaceId);
  const uploadService = new UploadService(
    storage,
    new PortabilityUploadStore(db.pool, db.jobs, quota, {
      hashingKey: db.config.hashingKey,
    }),
    { originId: randomUUID(), maximumBytes: 67108864n },
  );
  stops.push(uploadService);
  const uploaded = await uploadService.accept(
    { body: await storage.open(download.objectKey) },
    actor,
  );
  expect(uploaded.sha256).toBe(published.sha256);
  const uploadObject = (
    await db.root.query(
      "SELECT object_key FROM portability_objects WHERE object_id=$1",
      [uploaded.id],
    )
  ).rows[0].object_key as string;
  const path = await storage.spool.pathForRead(uploadObject);
  const reader = await openArchive({
    path,
    expectedArchiveHash: uploaded.sha256,
  });
  const manifest = reader.manifest;
  expect(manifest.archive_id).not.toBe(uploaded.id);
  const checked = await validateArchive(reader, {
    archiveHash: uploaded.sha256,
    maxRows: 1000,
    targetOwnerEmail: actor.email,
  });
  expect(checked.valid, JSON.stringify(checked.errors)).toBe(true);
  expect(ENTITY_NAMES.every((e) => checked.counts[e] > 0)).toBe(true);
  const requesterHash = uploadRequesterHash(db.config.hashingKey, actor.userId);
  const validation = await requestValidation(
    db,
    actor,
    uploaded.id,
    uploaded.sha256,
    randomUUID(),
    requesterHash,
  );
  const validationClaim = await claimJob(db);
  expect(validationClaim.id).toBe(validation);
  const measured = sqlValidationResult(checked);
  await completeValidation(
    db,
    actor.workspaceId,
    validation,
    validationClaim.fence,
    manifest,
    measured,
  );
  if (options?.headroom !== undefined)
    await db.root.query(
      "UPDATE portability_temp_budget SET byte_limit=(SELECT coalesce(sum(temporary_byte_cap),0) FROM portability_jobs)+$1",
      [options.headroom],
    );
  const job = await withTenant(db.pool, actor.workspaceId, async (tx) => {
    const id = (
      await tx.query(
        "SELECT public.portability_prepare_import($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text) AS id",
        [
          validation,
          randomUUID(),
          actor.membershipId,
          actor.userId,
          requesterHash,
        ],
      )
    ).rows[0].id as string;
    const reservation = await quota.reserve(tx, {
      jobId: id,
      archiveHash: uploaded.sha256,
      ...importDimensions(measured),
    });
    await quota.bindArchive(tx, {
      jobId: id,
      reservationId: reservation.id,
      archiveHash: uploaded.sha256,
    });
    return { id, reservationId: reservation.id };
  });
  const claimed = await claimJob(db);
  expect(claimed.id).toBe(job.id);
  const worker = <T>(
    fn: (
      tx: import("../../../packages/db/src/tenant-transaction.js").TenantTx,
    ) => Promise<T>,
  ) => withTenant(db.jobs, actor.workspaceId, fn);
  const proof = {
    retirementId: randomUUID(),
    sourceArtifactId: seeded.jobId,
    archiveObjectId: manifest.archive_id,
    archiveHash: uploaded.sha256,
    targetWorkspaceId: actor.workspaceId,
    sourceWorkspaceId: manifest.source.workspace_id,
    sourceOriginId: manifest.source.origin_id,
    sourceLedgerId: manifest.source.ledger_id,
    requiredFrom: "2020-01-01T00:00:00.000000Z",
    snapshotAt: manifest.source.snapshot_at,
    snapshotHead: manifest.source.journal_head,
    through: manifest.source.journal_head,
    sourceGateId: null,
  };
  if (!options?.prepareOnly)
    await worker((tx) =>
      tx.query("SELECT public.portability_import_admit($1,$2,$3)", [
        job.id,
        claimed.fence,
        JSON.stringify(proof),
      ]),
    );
  const opened = await openArchive({
    path,
    expectedArchiveHash: uploaded.sha256,
  });
  const rows = new Map<EntityName, Record<string, unknown>[]>();
  try {
    for (const entity of ENTITY_NAMES) {
      const parts: Buffer[] = [];
      for await (const b of opened.open(`entities/${entity}.ndjson`))
        parts.push(Buffer.from(b));
      const entityRows = Buffer.concat(parts)
        .toString("utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      rows.set(entity, entityRows);
      if (entity === "conversations")
        expect(entityRows[0]!.created_at).toBe("0000-02-29T12:34:56.123456Z");
      if (!options?.prepareOnly)
        for (let index = 0; index < entityRows.length; index++)
          await worker((tx) =>
            tx.query("SELECT public.portability_import_stage($1,$2,$3,$4,$5)", [
              job.id,
              claimed.fence,
              entity,
              String(index),
              JSON.stringify(entityRows[index]),
            ]),
          );
    }
  } finally {
    await opened.close();
  }
  const resolve = async (entity: EntityName, id: string) =>
    (
      await worker((tx) =>
        tx.query(
          "SELECT public.portability_import_resolve($1,$2,$3,$4) AS id",
          [job.id, claimed.fence, entity, id],
        ),
      )
    ).rows[0].id as string;
  return {
    blob,
    blobHash,
    db,
    seeded,
    storage,
    store,
    publisher,
    actor,
    admin,
    jobId: job.id,
    reservationId: job.reservationId,
    fence: claimed.fence,
    worker,
    uploaded,
    manifest,
    proof,
    rows,
    path,
    resolve,
  };
}
