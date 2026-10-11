export type StorageOptions = { signal?: AbortSignal };
export interface StoragePort {
  put(
    key: string,
    bytes: Uint8Array,
    contentType: string,
    options?: StorageOptions,
  ): Promise<void>;
  open(
    key: string,
    options?: StorageOptions,
  ): Promise<ReadableStream<Uint8Array>>;
  delete(key: string, options?: StorageOptions): Promise<void>;
  putStream(
    key: string,
    stream: ReadableStream<Uint8Array>,
    contentType: string,
    options?: StorageOptions,
  ): Promise<void>;
}
export function validateStorageKey(key: string) {
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,500}$/.test(key) ||
    key.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error("Invalid storage key");
  return key;
}
