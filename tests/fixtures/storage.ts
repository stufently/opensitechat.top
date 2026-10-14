import { readFile } from "node:fs/promises";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
import { S3Storage } from "../../packages/adapters/src/storage/s3.js";
import type { StoragePort } from "../../packages/domain/src/ports/storage.js";
/** Optional integration backend; the supplied file belongs to the isolated S3 test runner. */
export async function fixtureStorage(directory: string): Promise<StoragePort> {
  const file = process.env.OSC_TEST_S3_CONFIG;
  if (!file) return new LocalStorage(directory);
  const config = JSON.parse(await readFile(file, "utf8"));
  if (
    typeof config.endpoint !== "string" ||
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(config.endpoint) ||
    config.bucket !== "osc-test"
  )
    throw new Error("Invalid isolated S3 fixture");
  return new S3Storage(config);
}
