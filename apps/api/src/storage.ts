import type { AppConfig } from "../../../packages/contracts/src/config.js";
import { resolvePortabilitySpoolPath } from "../../../packages/contracts/src/config.js";
import { LocalStorage } from "../../../packages/adapters/src/storage/local.js";
import { S3Storage } from "../../../packages/adapters/src/storage/s3.js";
import {
  CompositeStoragePort,
  PortabilitySpoolStorage,
} from "../../../packages/adapters/src/storage/portability-spool.js";

export function createStorage(config: AppConfig): CompositeStoragePort {
  const s3 = config.storageS3;
  const primary = s3
    ? new S3Storage({
        bucket: s3.bucket,
        region: s3.region,
        endpoint: s3.endpoint,
        forcePathStyle: s3.forcePathStyle,
        credentials:
          s3.accessKeyId && s3.secretAccessKey
            ? {
                accessKeyId: s3.accessKeyId,
                secretAccessKey: s3.secretAccessKey,
              }
            : undefined,
      })
    : new LocalStorage(config.storagePath);
  const root = resolvePortabilitySpoolPath({
    spoolPath: config.portability?.spoolPath,
    storagePath: config.storagePath,
    journalDirectory: config.privacyJournal?.directory,
    journalBackupDirectory: config.privacyJournal?.backupDirectory,
  });
  return new CompositeStoragePort({
    primary,
    spool: new PortabilitySpoolStorage({ root }),
  });
}
