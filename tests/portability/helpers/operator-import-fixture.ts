import type { MigrationAuthorityPort } from "../../../packages/domain/src/ports/migration-authority.js";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { expect } from "vitest";
import { UploadService } from "../../../packages/domain/src/portability/upload-service.js";
import { PortabilityUploadStore } from "../../../packages/adapters/src/portability/upload-store.js";
import { SelfhostProtocolQuota } from "../../../packages/adapters/src/portability/selfhost-protocol-quota.js";
import {
  LocalTombstoneStore,
  enrollLocalTombstoneStore,
} from "../../../packages/adapters/src/privacy/tombstones.js";
import type { PrivacyService } from "../../../packages/domain/src/privacy/deletion.js";
import { ENTITY_NAMES } from "../../../packages/domain/src/portability/protocol/archive-types.js";
import {
  PortabilityService,
  type PortabilityActor,
} from "../../../packages/adapters/src/portability/portability-service.js";

const RETAINED_FROM = "2020-01-01T00:00:00.000Z";

export type ImportService = PortabilityService & {
  requestImport(
    actor: PortabilityActor,
    input: { readonly validationId: string },
    commandId: string,
  ): Promise<{ id: string; kind: "import"; state: string }>;
};

export type SeenEnrollment = { workspaceId: string; enrollmentId: string };

function asImport(service: PortabilityService): ImportService {
  return service as ImportService;
}

export async function targetJournal(f: {
  directory: string;
}): Promise<{ originId: string; journal: LocalTombstoneStore }> {
  const originId = randomUUID();
  const paths = {
    directory: `${f.directory}/target-journal-${originId}`,
    backupDirectory: `${f.directory}/target-mirror-${originId}`,
    originId,
  };
  await mkdir(paths.directory, { mode: 0o700 });
  await mkdir(paths.backupDirectory, { mode: 0o700 });
  const coverage = await enrollLocalTombstoneStore({
    ...paths,
    retainedFrom: RETAINED_FROM,
  });
  (f as { targetLedgerId?: string }).targetLedgerId = coverage.ledger_id;
  return { originId, journal: new LocalTombstoneStore(paths) };
}

export function portability(
  f: any,
  originId: string,
  journal: LocalTombstoneStore,
  privacy: PrivacyService,
  enrollment: {
    authorityFor: (
      workspaceId: string,
      enrollmentId: string,
    ) => Promise<MigrationAuthorityPort>;
  },
  seen?: SeenEnrollment[],
): ImportService {
  const options = {
    hashingKey: f.db.config.hashingKey,
    originId,
    appVersion: "1.0.0",
    journal,
    expectedLedgerId: f.targetLedgerId,
    requiredFrom: f.enrollment.requiredFrom,
    imports: {
      privacy,
      authorityFor: async (workspaceId: string, enrollmentId: string) => {
        seen?.push({ workspaceId, enrollmentId });
        return enrollment.authorityFor(workspaceId, enrollmentId);
      },
    },
  };
  return asImport(
    new PortabilityService(
      f.db.pool,
      f.db.jobs,
      f.storage,
      new SelfhostProtocolQuota(),
      options,
    ),
  );
}

export async function uploadArchive(f: any, originId: string) {
  const upload = new UploadService(
    f.storage,
    new PortabilityUploadStore(
      f.db.pool,
      f.db.jobs,
      new SelfhostProtocolQuota(),
      {
        hashingKey: f.db.config.hashingKey,
      },
    ),
    { originId, maximumBytes: 67108864n },
  );
  const uploaded = await upload.accept(
    { body: await f.storage.open(f.download.objectKey) },
    f.target,
  );
  expect(uploaded.sha256).toBe(f.hash);
  expect(uploaded.id).not.toBe(f.objectId);
  return { upload, uploaded };
}

export async function validateArchive(
  service: ImportService,
  f: any,
  archiveRef: string,
) {
  const requested = await service.requestValidation(
    f.target,
    { archiveRef, sha256: f.hash },
    randomUUID(),
  );
  await service.tick();
  const job = await service.job(f.target, requested.id);
  expect(job.validation?.valid, JSON.stringify(job.validation?.errors)).toBe(
    true,
  );
  expect(
    ENTITY_NAMES.every((name) => (job.validation?.counts[name] ?? 0) > 0),
  ).toBe(true);
  return job;
}

export async function lifecycle(f: any, workspaceId: string): Promise<string> {
  const row = await f.db.root.query(
    "SELECT lifecycle FROM workspaces WHERE id=$1",
    [workspaceId],
  );
  return row.rows[0].lifecycle;
}
