import type { AppConfig } from "../../../packages/contracts/src/config.js";
import { LocalStorage } from "../../../packages/adapters/src/storage/local.js";
import { S3Storage } from "../../../packages/adapters/src/storage/s3.js";
import type { StoragePort } from "../../../packages/domain/src/ports/storage.js";
export function createStorage(config: AppConfig): StoragePort {
  const s3 = config.storageS3;
  return s3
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
}
