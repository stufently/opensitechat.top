import { PortabilityDownloads } from "./portability-downloads.js";
import { PortabilityOperators } from "./portability-operators.js";
import { PortabilityTransferActions } from "./portability-transfer-actions.js";
import { ProjectTransferReadAuthority } from "../../../packages/adapters/src/portability/transfer/read-authority.js";
import type { SafeTransferHttps } from "../../../packages/adapters/src/portability/transfer/safe-https.js";
import type { Pool } from "pg";
import type { AppConfig } from "../../../packages/contracts/src/config.js";
import type { StoragePort } from "../../../packages/domain/src/ports/storage.js";
import {
  UPLOAD_BYTE_CEILING,
  UploadService,
} from "../../../packages/domain/src/portability/upload-service.js";
import { LocalTombstoneStore } from "../../../packages/adapters/src/privacy/tombstones.js";
import { PortabilityService } from "../../../packages/adapters/src/portability/portability-service.js";
import { PortabilityUploadStore } from "../../../packages/adapters/src/portability/upload-store.js";
import { SelfhostProtocolQuota } from "../../../packages/adapters/src/portability/selfhost-protocol-quota.js";
import { RemoteTransferEnrollmentService } from "../../../packages/adapters/src/portability/transfer/enrollment.js";
import { CompositeStoragePort } from "../../../packages/adapters/src/storage/portability-spool.js";
import type { PrivacyRuntime } from "./privacy-runtime.js";
import type { TransferRuntime } from "./transfer-runtime.js";

export type PortabilityRuntime = {
  service: PortabilityService;
  uploads: UploadService;
  downloads: PortabilityDownloads;
  enrollment: RemoteTransferEnrollmentService;
  operators: PortabilityOperators;
  transfers: PortabilityTransferActions;
  stop: () => Promise<void>;
};

export function createPortabilityRuntime(
  config: AppConfig,
  tenants: Pool,
  jobs: Pool,
  auth: Pool,
  storage: StoragePort,
  privacy: PrivacyRuntime,
  transfer: TransferRuntime,
  options: { transferHttps?: SafeTransferHttps } = {},
): PortabilityRuntime | undefined {
  const journalConfig = config.privacyJournal;
  if (journalConfig === undefined || !(storage instanceof CompositeStoragePort))
    return undefined;
  const quota = new SelfhostProtocolQuota();
  const journal =
    transfer.journal ??
    new LocalTombstoneStore({
      directory: journalConfig.directory,
      backupDirectory: journalConfig.backupDirectory,
      originId: journalConfig.originId,
    });
  const enrollment = new RemoteTransferEnrollmentService(tenants, jobs, auth, {
    masterKey: config.masterKey,
    https: options.transferHttps,
  });
  const service = new PortabilityService(tenants, jobs, storage, quota, {
    hashingKey: config.hashingKey,
    originId: journalConfig.originId,
    appVersion: "1.0.0",
    journal,
    expectedLedgerId: journalConfig.ledgerId,
    requiredFrom: journalConfig.requiredFrom,
    ...(transfer.gates ? { transferGates: transfer.gates } : {}),
    imports: {
      privacy: privacy.privacy,
      authorityFor: (workspaceId, enrollmentId) =>
        enrollment.authorityFor(workspaceId, enrollmentId),
    },
  });
  const uploads = new UploadService(
    storage,
    new PortabilityUploadStore(tenants, jobs, quota, {
      hashingKey: config.hashingKey,
    }),
    { originId: journalConfig.originId, maximumBytes: UPLOAD_BYTE_CEILING },
  );
  const downloads = new PortabilityDownloads(service, storage);
  const operators = new PortabilityOperators(tenants);
  const read =
    transfer.gates && config.transferJournal
      ? new ProjectTransferReadAuthority(jobs, auth, transfer.gates, journal, {
          originId: journalConfig.originId,
          ledgerId: journalConfig.ledgerId,
          requiredFrom: journalConfig.requiredFrom,
          gateLedgerId: config.transferJournal.ledgerId,
          gateRequiredFrom: config.transferJournal.requiredFrom,
          hashingKey: config.hashingKey,
        })
      : undefined;
  const transfers = new PortabilityTransferActions({
    tenants,
    jobs,
    auth,
    privacy: privacy.privacy,
    gates: transfer.gates,
    read,
    enrollment,
    service,
    operators,
  });
  let stopTask: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (stopTask) return stopTask;
    const attempt = (async () => {
      const results = await Promise.allSettled([
        Promise.resolve().then(() => service.stop()),
        Promise.resolve().then(() => uploads.stop()),
        Promise.resolve().then(() => downloads.stop()),
        Promise.resolve().then(() => operators.stop()),
      ]);
      const errors: unknown[] = [];
      for (const result of results) {
        if (result.status === "rejected") errors.push(result.reason);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1)
        throw new AggregateError(errors, "PORTABILITY_STOP_FAILED");
    })().then(
      () => undefined,
      (error: unknown) => {
        if (stopTask === attempt) stopTask = undefined;
        throw error;
      },
    );
    stopTask = attempt;
    return attempt;
  };
  return {
    service,
    uploads,
    downloads,
    enrollment,
    operators,
    transfers,
    stop,
  };
}
