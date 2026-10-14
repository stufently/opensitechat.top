import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { beforeAll, afterAll, test, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import sharp from "sharp";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { fixtureStorage } from "../fixtures/storage.js";
import type { StoragePort } from "../../packages/domain/src/ports/storage.js";
import {
  AttachmentService,
  attachReadyImages,
} from "../../packages/domain/src/conversations/attachments.js";
const db = attachmentDatabase(),
  c = db.config,
  pool = db.pool,
  auth = db.auth,
  jobs = db.jobs;
let directory: string, storage: StoragePort, service: AttachmentService;
beforeAll(async () => {
  await db.start();
  directory = await mkdtemp("/var/tmp/osc-attachment-test.");
  storage = await fixtureStorage(directory);
  service = new AttachmentService(pool, storage);
});
afterAll(async () => {
  await service.stop();
  await db.stop();
  await rm(directory, { recursive: true, force: true });
});
async function fixture() {
  const { actor } = await db.member();
  const site = await new WorkspacesService(pool).createSite(actor, {
    name: "Images",
    origin: "http://localhost:4000",
  });
  const visitors = new VisitorService(pool, auth, c),
    session = await visitors.createSession(
      site.public_key,
      "http://localhost:4000",
    ),
    visitor = await visitors.authenticate(session.token);
  return { actor, site, visitor, visitors };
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
test("real Sharp reencoding strips metadata; initial visitor ready image binds atomically once and private content denies visitor", async () => {
  const f = await fixture(),
    uploaded = await service.upload(f.visitor, stream(await image()), {
      mime: "image/png",
    });
  expect(uploaded.state).toBe("processing");
  expect(JSON.stringify(uploaded)).not.toMatch(/quarantine|ready_key/);
  await expect(
    service.authorizeContent(f.visitor, uploaded.id),
  ).rejects.toMatchObject({ code: "ATTACHMENT_NOT_READY" });
  await service.tick(jobs);
  expect((await service.get(f.visitor, uploaded.id)).state).toBe("ready");
  const grant = await service.authorizeContent(f.visitor, uploaded.id);
  const meta = await sharp(
    Buffer.from(
      await new Response(await storage.open(grant.key)).arrayBuffer(),
    ),
  ).metadata();
  expect(meta.exif).toBeUndefined();
  expect(meta.width).toBe(12);
  const created = await new ConversationsService(pool).createConversation(
    f.visitor,
    {
      first_message: {
        body: "With image",
        attachment_ids: [],
        client_message_id: randomUUID(),
      },
    },
    randomUUID(),
  );
  await withTenant(pool, f.actor.workspaceId, async (tx) => {
    const result = await attachReadyImages(
      tx,
      f.visitor,
      (
        await tx.query("SELECT * FROM conversations WHERE id=$1", [
          created.conversation.id,
        ])
      ).rows[0],
      created.message.id,
      [uploaded.id],
    );
    expect(result[0]!.id).toBe(uploaded.id);
    expect(JSON.stringify(result)).not.toContain(grant.key);
  });
  await expect(
    withTenant(pool, f.actor.workspaceId, async (tx) =>
      attachReadyImages(
        tx,
        f.visitor,
        (
          await tx.query("SELECT * FROM conversations WHERE id=$1", [
            created.conversation.id,
          ])
        ).rows[0],
        created.message.id,
        [uploaded.id],
      ),
    ),
  ).rejects.toMatchObject({ code: "ATTACHMENT_ALREADY_ATTACHED" });
  await withTenant(pool, f.actor.workspaceId, (tx) =>
    tx.query("UPDATE messages SET visibility='private'WHERE id=$1", [
      created.message.id,
    ]),
  );
  await expect(
    service.authorizeContent(f.visitor, uploaded.id),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(
    (await service.authorizeContent(f.actor, uploaded.id)).byte_size,
  ).toBeGreaterThan(0);
});
test("spoofed/oversized inputs, foreign session, and pending binding preserve durable reservations and draft boundary", async () => {
  const f = await fixture();
  await expect(
    service.upload(f.actor, stream(await image()), { mime: "image/png" }),
  ).rejects.toMatchObject({ code: "CONVERSATION_REQUIRED" });
  await expect(
    service.upload(f.visitor, stream(new Uint8Array(5 * 1024 * 1024 + 1)), {
      mime: "image/png",
    }),
  ).rejects.toMatchObject({ code: "IMAGE_TOO_LARGE" });
  const uploaded = await service.upload(
    f.visitor,
    stream(new TextEncoder().encode("not an image")),
    { mime: "image/png" },
  );
  await service.tick(jobs);
  expect((await service.get(f.visitor, uploaded.id)).state).toBe("rejected");
  await expect(
    service.authorizeContent(f.visitor, uploaded.id),
  ).rejects.toMatchObject({ code: "ATTACHMENT_REJECTED" });
  const other = await f.visitors.createSession(
    f.site.public_key,
    "http://localhost:4000",
  );
  await expect(
    service.get(await f.visitors.authenticate(other.token), uploaded.id),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  const accounts = await withTenant(pool, f.actor.workspaceId, (tx) =>
    tx.query("SELECT * FROM storage_accounts"),
  );
  expect(Number(accounts.rows[0].reserved_bytes)).toBe(0);
  expect(Number(accounts.rows[0].used_bytes)).toBe(0);
});
test("finalize fence is locked through its tenant transaction; expiry cannot replace a held valid fence", async () => {
  const f = await fixture(),
    uploaded = await service.upload(f.visitor, stream(await image()), {
      mime: "image/png",
    });
  const job = (
    await jobs.query("SELECT * FROM claim_attachment_job('process')")
  ).rows[0];
  expect(job.attachment_id).toBe(uploaded.id);
  await db.root.query(
    "UPDATE attachment_jobs SET lease_until=now()+interval'100 milliseconds'WHERE attachment_id=$1",
    [uploaded.id],
  );
  let unlock!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => (entered = resolve)),
    release = new Promise<void>((resolve) => (unlock = resolve));
  const held = withTenant(pool, f.actor.workspaceId, async (tx) => {
    expect(
      (
        await tx.query("SELECT attachment_fence_current($1,$2)AS ok", [
          uploaded.id,
          job.fence,
        ])
      ).rows[0].ok,
    ).toBe(true);
    entered();
    await release;
  });
  await gate;
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(
      (await jobs.query("SELECT * FROM claim_attachment_job('process')")).rows,
    ).toHaveLength(0);
  } finally {
    unlock();
    await held;
  }
  const replacement = (
    await jobs.query("SELECT * FROM claim_attachment_job('process')")
  ).rows[0];
  expect(replacement.fence).toBe(job.fence + 1);
  expect(
    (
      await withTenant(pool, f.actor.workspaceId, (tx) =>
        tx.query("SELECT attachment_fence_current($1,$2)AS ok", [
          uploaded.id,
          job.fence,
        ]),
      )
    ).rows[0].ok,
  ).toBe(false);
  await service.process(replacement);
});
test("cleanup failure retains reservation until durable GC succeeds; infrastructure retry exhausts after three retries and releases after cleanup", async () => {
  const f = await fixture();
  const failed = new AttachmentService(pool, {
    put: async () => {
      throw new Error("write failed");
    },
    open: storage.open.bind(storage),
    delete: async () => {
      throw new Error("cleanup failed");
    },
    putStream: storage.putStream.bind(storage),
  });
  await expect(
    failed.upload(f.visitor, stream(await image()), { mime: "image/png" }),
  ).rejects.toThrow("write failed");
  const stuck = (
    await withTenant(pool, f.actor.workspaceId, (tx) =>
      tx.query(
        "SELECT a.state,r.state AS reservation_state,sa.reserved_bytes FROM attachments a JOIN storage_reservations r ON r.attachment_id=a.id JOIN storage_accounts sa ON sa.workspace_id=a.workspace_id",
      ),
    )
  ).rows[0];
  expect(stuck.state).toBe("deleting");
  expect(stuck.reservation_state).toBe("reserved");
  expect(Number(stuck.reserved_bytes)).toBe(5 * 1024 * 1024);
  await failed.stop();
  await service.gc(jobs);
  const retried = new AttachmentService(pool, {
    put: storage.put.bind(storage),
    open: async () => {
      throw new Error("temporary read outage");
    },
    delete: storage.delete.bind(storage),
    putStream: storage.putStream.bind(storage),
  });
  const uploaded = await retried.upload(f.visitor, stream(await image()), {
    mime: "image/png",
  });
  for (let i = 0; i < 4; i++) {
    await retried.tick(jobs);
    if (i < 3) {
      expect((await retried.get(f.visitor, uploaded.id)).state).toBe(
        "processing",
      );
      await new Promise((resolve) => setTimeout(resolve, 1050));
    }
  }
  expect((await retried.get(f.visitor, uploaded.id)).state).toBe("rejected");
  const account = (
    await withTenant(pool, f.actor.workspaceId, (tx) =>
      tx.query("SELECT * FROM storage_accounts"),
    )
  ).rows[0];
  expect(Number(account.reserved_bytes)).toBe(0);
  expect(Number(account.used_bytes)).toBe(0);
  await retried.stop();
});
test("GC round robin survives deleting its previous turn metadata and visits three workspace backlogs within four claims", async () => {
  const fixtures = await Promise.all([fixture(), fixture(), fixture()]);
  for (const f of fixtures)
    for (let i = 0; i < 3; i++) {
      const uploaded = await service.upload(f.visitor, stream(await image()), {
        mime: "image/png",
      });
      await withTenant(pool, f.actor.workspaceId, (tx) =>
        tx.query(
          "UPDATE attachments SET state='uploading',expires_at=now()-interval'25 hours'WHERE id=$1",
          [uploaded.id],
        ),
      );
    }
  await service.gc(jobs);
  await service.gc(jobs);
  const counts = [];
  for (const f of fixtures) {
    const deleted = (
      await withTenant(pool, f.actor.workspaceId, (tx) =>
        tx.query(
          "SELECT count(*)::integer AS n FROM attachments WHERE state='deleted'",
        ),
      )
    ).rows[0].n;
    counts.push(deleted);
  }
  expect(counts.every((n) => n > 0)).toBe(true);
  for (let i = 0; i < 3; i++) await service.gc(jobs);
});
test("candidate object key is durably recorded before external output write so crash recovery can collect it", async () => {
  const f = await fixture();
  let recorded = false;
  const worker = new AttachmentService(pool, {
    put: async (key, bytes, mime, options) => {
      if (key.startsWith("images/")) {
        const rows = await withTenant(pool, f.actor.workspaceId, (tx) =>
          tx.query(
            "SELECT object_key FROM attachment_objects WHERE object_key=$1",
            [key],
          ),
        );
        recorded = rows.rowCount === 1;
      }
      return storage.put(key, bytes, mime, options);
    },
    open: storage.open.bind(storage),
    delete: storage.delete.bind(storage),
    putStream: storage.putStream.bind(storage),
  });
  const uploaded = await worker.upload(f.visitor, stream(await image()), {
    mime: "image/png",
  });
  await worker.tick(jobs);
  expect(recorded).toBe(true);
  expect((await worker.get(f.visitor, uploaded.id)).state).toBe("ready");
  await worker.stop();
});
test("lease replacement after actual output write preserves quarantine and cannot commit or release quota from the stale worker", async () => {
  const f = await fixture();
  let replace = true,
    replacement: any;
  const worker = new AttachmentService(pool, {
    put: async (key, bytes, mime, options) => {
      await storage.put(key, bytes, mime, options);
      if (key.startsWith("images/") && replace) {
        replace = false;
        await db.root.query(
          "UPDATE attachment_jobs SET lease_until=now()-interval'1 second'WHERE workspace_id=$1",
          [f.actor.workspaceId],
        );
        replacement = (
          await jobs.query("SELECT * FROM claim_attachment_job('process')")
        ).rows[0];
      }
    },
    open: storage.open.bind(storage),
    delete: storage.delete.bind(storage),
    putStream: storage.putStream.bind(storage),
  });
  const uploaded = await worker.upload(f.visitor, stream(await image()), {
    mime: "image/png",
  });
  await worker.tick(jobs);
  const row = (
    await withTenant(pool, f.actor.workspaceId, (tx) =>
      tx.query("SELECT * FROM attachments WHERE id=$1", [uploaded.id]),
    )
  ).rows[0];
  expect(row.state).toBe("processing");
  const original = await storage.open(row.quarantine_key);
  await original.cancel();
  expect(
    Number(
      (
        await withTenant(pool, f.actor.workspaceId, (tx) =>
          tx.query("SELECT reserved_bytes FROM storage_accounts"),
        )
      ).rows[0].reserved_bytes,
    ),
  ).toBe(5 * 1024 * 1024);
  await worker.process(replacement);
  expect((await worker.get(f.visitor, uploaded.id)).state).toBe("ready");
  await worker.stop();
});
test("actual image dimensions, pixel count, animation and MIME mismatch reject without infrastructure retries; pending/max-three/foreign binding returns no state leak", async () => {
  const f = await fixture();
  const cases = [
    { bytes: await image(), mime: "image/jpeg" },
    {
      bytes: await sharp({
        create: { width: 10001, height: 1, channels: 3, background: "red" },
      })
        .png()
        .toBuffer(),
      mime: "image/png",
    },
    {
      bytes: await sharp({
        create: { width: 6000, height: 5000, channels: 3, background: "red" },
      })
        .png()
        .toBuffer(),
      mime: "image/png",
    },
    {
      bytes: await sharp(
        Buffer.from([
          ...Array(4).fill([255, 0, 0]).flat(),
          ...Array(4).fill([0, 0, 255]).flat(),
        ]),
        { raw: { width: 2, height: 4, pageHeight: 2, channels: 3 } },
      )
        .webp({ loop: 0, delay: [100, 100] })
        .toBuffer(),
      mime: "image/webp",
    },
  ];
  expect(
    (await sharp(cases[3]!.bytes, { animated: true }).metadata()).pages,
  ).toBe(2);
  for (const item of cases) {
    const upload = await service.upload(f.visitor, stream(item.bytes), {
      mime: item.mime,
    });
    await service.tick(jobs);
    expect((await service.get(f.visitor, upload.id)).state).toBe("rejected");
  }
  const upload = await service.upload(f.visitor, stream(await image()), {
    mime: "image/png",
  });
  const created = await new ConversationsService(pool).createConversation(
    f.visitor,
    {
      first_message: {
        body: "Pending",
        attachment_ids: [],
        client_message_id: randomUUID(),
      },
    },
    randomUUID(),
  );
  const bind = (ids: string[]) =>
    withTenant(pool, f.actor.workspaceId, async (tx) =>
      attachReadyImages(
        tx,
        f.visitor,
        (
          await tx.query("SELECT * FROM conversations WHERE id=$1", [
            created.conversation.id,
          ])
        ).rows[0],
        created.message.id,
        ids,
      ),
    );
  await expect(bind([upload.id])).rejects.toMatchObject({
    code: "ATTACHMENT_NOT_READY",
    details: { attachment_id: upload.id, retry_after_ms: 1000 },
  });
  await expect(bind([upload.id, upload.id])).rejects.toMatchObject({
    code: "INVALID_ATTACHMENTS",
  });
  await expect(
    bind(Array.from({ length: 4 }, () => randomUUID())),
  ).rejects.toMatchObject({ code: "INVALID_ATTACHMENTS" });
  await expect(bind([randomUUID()])).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await service.tick(jobs);
});
test("stop reports an unsettled writer and fences its late put before another worker recovers", async () => {
  const f = await fixture();
  let entered!: () => void, unlock!: () => void, lateDeleted!: () => void;
  const gate = new Promise<void>((resolve) => (entered = resolve)),
    release = new Promise<void>((resolve) => (unlock = resolve)),
    deleted = new Promise<void>((resolve) => (lateDeleted = resolve));
  let written = false;
  const worker = new AttachmentService(pool, {
    put: async (key, bytes, mime, options) => {
      if (key.startsWith("images/")) {
        entered();
        await release;
        await storage.put(key, bytes, mime);
        written = true;
      } else await storage.put(key, bytes, mime, options);
    },
    open: storage.open.bind(storage),
    delete: async (key, options) => {
      await storage.delete(key, options);
      if (written && key.startsWith("images/")) lateDeleted();
    },
    putStream: storage.putStream.bind(storage),
  });
  const uploaded = await worker.upload(f.visitor, stream(await image()), {
      mime: "image/png",
    }),
    run = worker.tick(jobs);
  await gate;
  const started = Date.now();
  await expect(worker.stop()).rejects.toMatchObject({ name: "TimeoutError" });
  expect(Date.now() - started).toBeLessThan(12000);
  expect((await worker.get(f.visitor, uploaded.id)).state).toBe("processing");
  unlock();
  await run;
  await deleted;
  await new Promise((resolve) => setTimeout(resolve, 1050));
  await service.tick(jobs);
  expect((await service.get(f.visitor, uploaded.id)).state).toBe("ready");
});
test("GC retains attached content past 24 hours, releases unused ready bytes and denies deleted visitors before physical cleanup", async () => {
  const f = await fixture(),
    upload = await service.upload(f.visitor, stream(await image()), {
      mime: "image/png",
    });
  await service.tick(jobs);
  const created = await new ConversationsService(pool).createConversation(
    f.visitor,
    {
      first_message: {
        body: "Keep",
        attachment_ids: [],
        client_message_id: randomUUID(),
      },
    },
    randomUUID(),
  );
  await withTenant(pool, f.actor.workspaceId, async (tx) => {
    await attachReadyImages(
      tx,
      f.visitor,
      (
        await tx.query("SELECT * FROM conversations WHERE id=$1", [
          created.conversation.id,
        ])
      ).rows[0],
      created.message.id,
      [upload.id],
    );
    await tx.query(
      "UPDATE attachments SET expires_at=now()-interval'25 hours'WHERE id=$1",
      [upload.id],
    );
  });
  await service.gc(jobs);
  expect((await service.get(f.visitor, upload.id)).state).toBe("attached");
  const grant = await service.authorizeContent(f.visitor, upload.id);
  const opened = await storage.open(grant.key);
  await opened.cancel();
  const unused = await service.upload(f.visitor, stream(await image()), {
    mime: "image/png",
  });
  await service.tick(jobs);
  await withTenant(pool, f.actor.workspaceId, (tx) =>
    tx.query(
      "UPDATE attachments SET expires_at=now()-interval'25 hours'WHERE id=$1",
      [unused.id],
    ),
  );
  await service.gc(jobs);
  await expect(service.get(f.visitor, unused.id)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await withTenant(pool, f.actor.workspaceId, (tx) =>
    tx.query("UPDATE visitors SET deleted_at=now()WHERE id=$1", [
      f.visitor.visitorId,
    ]),
  );
  await expect(
    service.authorizeContent(f.actor, upload.id),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  const bytes = await withTenant(pool, f.actor.workspaceId, (tx) =>
    tx.query("SELECT used_bytes FROM storage_accounts"),
  );
  expect(Number(bytes.rows[0].used_bytes)).toBe(grant.byte_size);
});
test("ten-second processing deadline aborts stalled storage, preserves retry reservation and permits recovery", async () => {
  const f = await fixture();
  let aborted = false;
  const worker = new AttachmentService(pool, {
    put: storage.put.bind(storage),
    open: async (_key, options) =>
      new Promise<ReadableStream<Uint8Array>>((_resolve, reject) =>
        options!.signal!.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(options!.signal!.reason);
          },
          { once: true },
        ),
      ),
    delete: storage.delete.bind(storage),
    putStream: storage.putStream.bind(storage),
  });
  const uploaded = await worker.upload(f.visitor, stream(await image()), {
    mime: "image/png",
  });
  const started = Date.now();
  await worker.tick(jobs);
  expect(Date.now() - started).toBeGreaterThanOrEqual(9900);
  expect(Date.now() - started).toBeLessThan(12000);
  expect(aborted).toBe(true);
  const row = (
    await withTenant(pool, f.actor.workspaceId, (tx) =>
      tx.query("SELECT state,attempts FROM attachments WHERE id=$1", [
        uploaded.id,
      ]),
    )
  ).rows[0];
  expect(row).toMatchObject({ state: "processing", attempts: 1 });
  await worker.stop();
  await new Promise((resolve) => setTimeout(resolve, 1050));
  await service.tick(jobs);
  expect((await service.get(f.visitor, uploaded.id)).state).toBe("ready");
}, 20000);
test("stop cancels an in-flight upload reader and releases its reservation only after private cleanup", async () => {
  const f = await fixture();
  const worker = new AttachmentService(pool, storage);
  let cancelled = false;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => (entered = resolve));
  const input = new ReadableStream<Uint8Array>({
    pull() {
      entered();
      return new Promise(() => {});
    },
    cancel() {
      cancelled = true;
    },
  });
  const upload = worker
    .upload(f.visitor, input, { mime: "image/png" })
    .catch((error) => error);
  await gate;
  for (let i = 0; i < 20; i++) {
    const count = (
      await withTenant(pool, f.actor.workspaceId, (tx) =>
        tx.query("SELECT count(*)::integer AS n FROM attachments"),
      )
    ).rows[0].n;
    if (count) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const started = Date.now();
  await worker.stop();
  expect(Date.now() - started).toBeLessThan(1500);
  expect(await upload).toBeInstanceOf(Error);
  expect(cancelled).toBe(true);
  const account = (
    await withTenant(pool, f.actor.workspaceId, (tx) =>
      tx.query("SELECT reserved_bytes FROM storage_accounts"),
    )
  ).rows[0];
  expect(Number(account.reserved_bytes)).toBe(0);
});
test("active bounded processing heartbeats its current durable lease and stops the heartbeat after ready commit", async () => {
  const f = await fixture();
  let entered!: () => void, unlock!: () => void;
  const gate = new Promise<void>((resolve) => (entered = resolve)),
    release = new Promise<void>((resolve) => (unlock = resolve));
  const worker = new AttachmentService(pool, {
    put: storage.put.bind(storage),
    open: async (key, options) => {
      entered();
      await release;
      return storage.open(key, options);
    },
    delete: storage.delete.bind(storage),
    putStream: storage.putStream.bind(storage),
  });
  const uploaded = await worker.upload(f.visitor, stream(await image()), {
      mime: "image/png",
    }),
    run = worker.tick(jobs);
  await gate;
  const original = (
    await db.root.query(
      "SELECT lease_until FROM attachment_jobs WHERE attachment_id=$1",
      [uploaded.id],
    )
  ).rows[0].lease_until;
  try {
    await new Promise((resolve) => setTimeout(resolve, 5250));
    const next = (
      await db.root.query(
        "SELECT lease_until FROM attachment_jobs WHERE attachment_id=$1",
        [uploaded.id],
      )
    ).rows[0].lease_until;
    expect(
      new Date(next).getTime() - new Date(original).getTime(),
    ).toBeGreaterThan(4500);
  } finally {
    unlock();
    await run;
    await worker.stop();
  }
  expect(
    (
      await db.root.query(
        "SELECT lease_until FROM attachment_jobs WHERE attachment_id=$1",
        [uploaded.id],
      )
    ).rows[0].lease_until,
  ).toBeNull();
}, 15000);
test("job role cannot read payload tables or tenant fence functions; foreign tenant fences reveal nothing", async () => {
  const f = await fixture(),
    upload = await service.upload(f.visitor, stream(await image()), {
      mime: "image/png",
    });
  const job = (
    await jobs.query("SELECT * FROM claim_attachment_job('process')")
  ).rows[0];
  await expect(
    jobs.query("SELECT quarantine_key FROM attachments"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    jobs.query("SELECT attachment_fence_current($1,$2)", [
      upload.id,
      job.fence,
    ]),
  ).rejects.toMatchObject({ code: "42501" });
  const foreign = await fixture();
  expect(
    (
      await withTenant(pool, foreign.actor.workspaceId, (tx) =>
        tx.query("SELECT attachment_fence_current($1,$2)AS ok", [
          upload.id,
          job.fence,
        ]),
      )
    ).rows[0].ok,
  ).toBe(false);
  await service.process(job);
});
test("workspace round robin reaches a third workspace before revisiting two older backlogs and enforces two global/one tenant slots", async () => {
  const fixtures = await Promise.all([fixture(), fixture(), fixture()]);
  for (const f of fixtures)
    for (let i = 0; i < 3; i++)
      await service.upload(f.visitor, stream(await image()), {
        mime: "image/png",
      });
  const first = (
      await jobs.query("SELECT * FROM claim_attachment_job('process')")
    ).rows[0],
    second = (await jobs.query("SELECT * FROM claim_attachment_job('process')"))
      .rows[0];
  expect(first.workspace_id).not.toBe(second.workspace_id);
  expect(
    (await jobs.query("SELECT * FROM claim_attachment_job('process')")).rows,
  ).toHaveLength(0);
  for (const job of [first, second])
    await withTenant(pool, job.workspace_id, (tx) =>
      tx.query("SELECT release_attachment_job($1,$2,1)", [
        job.attachment_id,
        job.fence,
      ]),
    );
  const third = (
    await jobs.query("SELECT * FROM claim_attachment_job('process')")
  ).rows[0];
  expect(third.workspace_id).not.toBe(first.workspace_id);
  expect(third.workspace_id).not.toBe(second.workspace_id);
});
