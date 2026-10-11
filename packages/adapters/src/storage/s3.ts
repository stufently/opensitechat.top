import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListMultipartUploadsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import type { S3ClientConfig } from "@aws-sdk/client-s3";
import type {
  StorageOptions,
  StoragePort,
} from "../../../domain/src/ports/storage.js";
import { validateStorageKey } from "../../../domain/src/ports/storage.js";
type Client = {
  send(command: any, options?: { abortSignal?: AbortSignal }): Promise<any>;
};
export class S3Storage implements StoragePort {
  private readonly client: Client;
  private readonly bucket: string;
  constructor(config: {
    bucket: string;
    region: string;
    endpoint?: string;
    credentials?: S3ClientConfig["credentials"];
    forcePathStyle?: boolean;
    client?: Client;
  }) {
    this.bucket = config.bucket;
    this.client =
      config.client ??
      new S3Client({
        region: config.region,
        endpoint: config.endpoint,
        credentials: config.credentials,
        forcePathStyle: config.forcePathStyle,
      });
  }
  async put(
    key: string,
    bytes: Uint8Array,
    mime: string,
    options?: StorageOptions,
  ) {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: validateStorageKey(key),
        Body: bytes,
        ContentType: mime,
        CacheControl: "private, no-store",
      }),
      { abortSignal: options?.signal },
    );
  }
  async open(
    key: string,
    options?: StorageOptions,
  ): Promise<ReadableStream<Uint8Array>> {
    const response = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: validateStorageKey(key),
      }),
      { abortSignal: options?.signal },
    );
    if (!response.Body?.transformToWebStream)
      throw new Error("Missing object body");
    return response.Body.transformToWebStream();
  }
  async delete(key: string, options?: StorageOptions) {
    validateStorageKey(key);
    const signal = options?.signal ?? AbortSignal.timeout(5000);
    let KeyMarker: string | undefined, UploadIdMarker: string | undefined;
    for (;;) {
      signal.throwIfAborted();
      const page = await this.client.send(
        new ListMultipartUploadsCommand({
          Bucket: this.bucket,
          Prefix: key,
          KeyMarker,
          UploadIdMarker,
        }),
        { abortSignal: signal },
      );
      for (const upload of page.Uploads ?? []) {
        if (upload.Key !== key) continue;
        if (!upload.UploadId)
          throw new Error("Missing multipart cleanup identifier");
        try {
          await this.client.send(
            new AbortMultipartUploadCommand({
              Bucket: this.bucket,
              Key: key,
              UploadId: upload.UploadId,
            }),
            { abortSignal: signal },
          );
        } catch (error) {
          if ((error as { name?: string }).name !== "NoSuchUpload") throw error;
        }
      }
      if (!page.IsTruncated) break;
      if (
        !page.NextKeyMarker ||
        (!page.NextUploadIdMarker && page.NextKeyMarker === KeyMarker)
      )
        throw new Error("Invalid multipart cleanup continuation");
      KeyMarker = page.NextKeyMarker;
      UploadIdMarker = page.NextUploadIdMarker;
    }
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
      { abortSignal: signal },
    );
  }
  async putStream(
    key: string,
    stream: ReadableStream<Uint8Array>,
    mime: string,
    options?: StorageOptions,
  ) {
    validateStorageKey(key);
    options?.signal?.throwIfAborted();
    const reader = stream.getReader();
    const input = { Bucket: this.bucket, Key: key };
    let uploadId: string | undefined;
    const abortRead = () => {
      void reader.cancel(options?.signal?.reason).catch(() => {});
    };
    options?.signal?.addEventListener("abort", abortRead, { once: true });
    try {
      const created = await this.client.send(
        new CreateMultipartUploadCommand({
          ...input,
          ContentType: mime,
          CacheControl: "private, no-store",
        }),
        { abortSignal: options?.signal },
      );
      uploadId = created.UploadId;
      if (!uploadId) throw new Error("Missing multipart upload identifier");
      const partSize = 5 * 1024 * 1024;
      let buffer = new Uint8Array(partSize),
        size = 0;
      const parts: { ETag: string; PartNumber: number }[] = [];
      const sendPart = async (bytes: Uint8Array) => {
        if (parts.length >= 10000)
          throw new Error("Multipart upload exceeds part limit");
        const PartNumber = parts.length + 1;
        const part = await this.client.send(
          new UploadPartCommand({
            ...input,
            UploadId: uploadId,
            PartNumber,
            Body: bytes,
          }),
          { abortSignal: options?.signal },
        );
        if (!part.ETag) throw new Error("Missing multipart part receipt");
        parts.push({ ETag: part.ETag, PartNumber });
      };
      for (;;) {
        options?.signal?.throwIfAborted();
        const { value, done } = await reader.read();
        options?.signal?.throwIfAborted();
        if (done) break;
        let offset = 0;
        while (offset < value.length) {
          const copied = Math.min(partSize - size, value.length - offset);
          buffer.set(value.subarray(offset, offset + copied), size);
          size += copied;
          offset += copied;
          if (size === partSize) {
            await sendPart(buffer);
            buffer = new Uint8Array(partSize);
            size = 0;
          }
        }
      }
      if (size || parts.length === 0) await sendPart(buffer.subarray(0, size));
      options?.signal?.throwIfAborted();
      await this.client.send(
        new CompleteMultipartUploadCommand({
          ...input,
          UploadId: uploadId,
          MultipartUpload: { Parts: parts },
        }),
        { abortSignal: options?.signal },
      );
    } catch (error) {
      await reader.cancel(error).catch(() => {});
      if (uploadId)
        await this.client
          .send(
            new AbortMultipartUploadCommand({ ...input, UploadId: uploadId }),
            { abortSignal: AbortSignal.timeout(5000) },
          )
          .catch(() => {});
      throw error;
    } finally {
      options?.signal?.removeEventListener("abort", abortRead);
      reader.releaseLock();
    }
  }
}
