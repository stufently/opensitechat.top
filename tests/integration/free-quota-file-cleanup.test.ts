import { verifySaaSFixtureOrigin } from "../fixtures/verified-saas-origin.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { beforeAll, afterAll, test, expect } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import sharp from "sharp";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
import { AttachmentService } from "../../packages/domain/src/conversations/attachments.js";
const db = attachmentDatabase(),
  pool = db.pool,
  auth = db.auth,
  jobs = db.jobs,
  c = db.config;
let directory: string, storage: LocalStorage, service: AttachmentService;
beforeAll(async () => {
  await db.start();
  directory = await mkdtemp("/var/tmp/osc-free-file-cleanup-");
  storage = new LocalStorage(directory);
  service = new AttachmentService(pool, storage);
});
afterAll(async () => {
  await service?.stop();
  await db.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function fixture() {
  const { actor } = await db.member();
  const site = await new WorkspacesService(pool).createSite(actor, {
    name: "Cleanup",
    origin: "https://quota-cleanup.example.test",
  });
  const visitors = new VisitorService(pool, auth, c);
  const visitor = await visitors.authenticate(
    (
      await visitors.createSession(
        site.public_key,
        "https://quota-cleanup.example.test",
      )
    ).token,
  );
  return { actor, site, visitor };
}
function stream(bytes: Uint8Array) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}
const image = () =>
  sharp({ create: { width: 12, height: 10, channels: 3, background: "red" } })
    .png()
    .withMetadata()
    .toBuffer();
test("free SaaS admission resumes only after a restarted collector deletes real retained quarantine objects", async () => {
  const f = await fixture();
  await db.root.query("UPDATE workspaces SET mode='saas' WHERE id=$1", [
    f.actor.workspaceId,
  ]);
  await verifySaaSFixtureOrigin(
    db,
    f.actor,
    f.site.id,
    "https://quota-cleanup.example.test",
  );
  const bytes = await image();
  const failed = new AttachmentService(pool, {
    put: async (key, data, mime, options) => {
      await storage.put(key, data, mime, options);
      throw new Error("Writer lost its acknowledgement");
    },
    putStream: storage.putStream.bind(storage),
    open: storage.open.bind(storage),
    delete: async () => {
      throw new Error("Storage temporarily unavailable");
    },
  });
  try {
    for (let n = 0; n < 100; n++) {
      await expect(
        failed.upload(f.visitor, stream(bytes), { mime: "image/png" }),
      ).rejects.toThrow("Writer lost its acknowledgement");
    }
    await expect(
      service.upload(f.visitor, stream(bytes), { mime: "image/png" }),
    ).rejects.toMatchObject({ status: 429, code: "QUOTA_EXCEEDED" });
    const rows = (
      await withTenant(pool, f.actor.workspaceId, (tx) =>
        tx.query(
          "SELECT quarantine_key FROM attachments WHERE state='deleting'",
        ),
      )
    ).rows;
    expect(rows).toHaveLength(100);
    const existing = await storage.open(rows[0].quarantine_key);
    await existing.cancel();
    await failed.stop();
    const removed: string[] = [];
    const restarted = new AttachmentService(pool, {
      put: storage.put.bind(storage),
      putStream: storage.putStream.bind(storage),
      open: storage.open.bind(storage),
      delete: async (key, options) => {
        await storage.delete(key, options);
        removed.push(key);
      },
    });
    try {
      await restarted.gc(jobs);
      expect(removed.length).toBeGreaterThan(0);
      for (const key of removed)
        await expect(storage.open(key)).rejects.toMatchObject({
          code: "ENOENT",
        });
      const account = (
        await withTenant(pool, f.actor.workspaceId, (tx) =>
          tx.query("SELECT reserved_bytes FROM storage_accounts"),
        )
      ).rows[0];
      expect(BigInt(account.reserved_bytes)).toBeLessThan(524288000n);
      await expect(
        restarted.upload(f.visitor, stream(bytes), { mime: "image/png" }),
      ).resolves.toHaveProperty("id");
    } finally {
      await restarted.stop();
    }
  } finally {
    await failed.stop();
  }
}, 120_000);
