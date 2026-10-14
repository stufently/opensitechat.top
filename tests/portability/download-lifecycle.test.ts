import { expect, test } from "vitest";
import { PortabilityDownloads } from "../../apps/api/src/portability-downloads.js";
import { DomainError } from "../../packages/contracts/src/common.js";
import type {
  PortabilityService,
  PortabilityDownload,
} from "../../packages/adapters/src/portability/portability-service.js";
import type { StoragePort } from "../../packages/domain/src/ports/storage.js";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const actor = {
  workspaceId: "workspace",
  membershipId: "member",
  userId: "user",
};
const proof: PortabilityDownload = {
  objectKey: "private",
  sha256: "a".repeat(64),
  bytes: 3n,
  fence: 1,
  expiresAt: "2026-12-01T00:00:00Z",
};
function service(download: () => Promise<PortabilityDownload>) {
  return { download } as unknown as PortabilityService;
}
function storage(open: () => Promise<ReadableStream<Uint8Array>>) {
  return { open } as unknown as StoragePort;
}

test("download revocation during an awaited storage read emits no stale bytes", async () => {
  const entered = deferred<void>(),
    release = deferred<void>();
  let allowed = true;
  const downloads = new PortabilityDownloads(
    service(async () => {
      if (!allowed) throw new DomainError(403, "PORTABILITY_DENIED");
      return proof;
    }),
    storage(
      async () =>
        new ReadableStream(
          {
            async pull(c) {
              entered.resolve();
              await release.promise;
              c.enqueue(new Uint8Array([1, 2, 3]));
              c.close();
            },
          },
          { highWaterMark: 0 },
        ),
    ),
  );
  const opened = await downloads.open(actor, "job");
  const bytes: number[] = [];
  const reading = new Promise<void>((resolve, reject) => {
    opened.stream.on("data", (chunk) => bytes.push(...chunk));
    opened.stream.once("end", resolve);
    opened.stream.once("error", reject);
  });
  void reading.catch(() => {});
  try {
    await entered.promise;
    allowed = false;
    release.resolve();
    await expect(reading).rejects.toMatchObject({ code: "PORTABILITY_DENIED" });
    expect(bytes).toEqual([]);
  } finally {
    release.resolve();
    opened.stream.destroy();
    await downloads.stop();
  }
});

test("stop drains an initial held metadata lookup and prevents opening storage afterward", async () => {
  const entered = deferred<void>(),
    release = deferred<void>();
  let opens = 0;
  const downloads = new PortabilityDownloads(
    service(async () => {
      entered.resolve();
      await release.promise;
      return proof;
    }),
    storage(async () => {
      opens++;
      return new ReadableStream();
    }),
  );
  const opening = downloads.open(actor, "job");
  void opening.catch(() => {});
  await entered.promise;
  const stopped = downloads.stop();
  void stopped.catch(() => {});
  release.resolve();
  try {
    await expect(opening).rejects.toMatchObject({
      code: "PORTABILITY_UNAVAILABLE",
    });
    await expect(stopped).resolves.toBeUndefined();
    expect(opens).toBe(0);
  } finally {
    const result = await opening.catch(() => undefined);
    result?.stream.destroy();
    await stopped.catch(() => {});
    await downloads.stop();
  }
}, 15000);

test("terminal reader cancellation failure remains observable during stop", async () => {
  const downloads = new PortabilityDownloads(
    service(async () => proof),
    storage(
      async () =>
        new ReadableStream({
          cancel() {
            throw new Error("CONTROLLED_CANCEL_FAILURE");
          },
        }),
    ),
  );
  const opened = await downloads.open(actor, "job");
  opened.stream.on("error", () => {});
  await expect(downloads.stop()).rejects.toBeDefined();
});
