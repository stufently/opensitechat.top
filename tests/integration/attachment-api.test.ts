import { beforeAll, afterAll, test, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import sharp from "sharp";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { buildApp } from "../../apps/api/src/app.js";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { AttachmentService } from "../../packages/domain/src/conversations/attachments.js";
import type { Actor } from "../../packages/contracts/src/common.js";
import type { StorageOptions } from "../../packages/domain/src/ports/storage.js";
const db = attachmentDatabase();
let directory: string;
beforeAll(async () => {
  await db.start();
  directory = await mkdtemp("/var/tmp/osc-http-images-");
});
afterAll(async () => {
  await db.stop();
  await rm(directory, { recursive: true, force: true });
});
function multipart(bytes: Buffer, fields: Record<string, string> = {}) {
  const boundary = `osc-${randomUUID()}`;
  const parts = [
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="test.png"\r\nContent-Type: image/png\r\n\r\n`,
    ),
    bytes,
    Buffer.from("\r\n"),
  ];
  for (const [name, value] of Object.entries(fields))
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(parts),
    type: `multipart/form-data; boundary=${boundary}`,
  };
}
async function fixture() {
  const { actor } = await db.member(),
    site = await new WorkspacesService(db.pool).createSite(actor, {
      name: "HTTP images",
      origin: db.config.widgetUrl,
    });
  const identity = new VisitorService(db.pool, db.auth, db.config),
    session = await identity.createSession(
      site.public_key,
      db.config.widgetUrl,
    ),
    visitor = await identity.authenticate(session.token);
  const chat = new ConversationsService(db.pool),
    created = await chat.createConversation(
      visitor,
      {
        first_message: {
          body: "HTTP",
          attachment_ids: [],
          client_message_id: randomUUID(),
        },
      },
      randomUUID(),
    );
  return { actor, visitor, session, site, chat, created };
}
const image = () =>
  sharp({ create: { width: 16, height: 12, channels: 3, background: "blue" } })
    .png()
    .toBuffer();
test("multipart metadata after the image is honored and invalid trailing fields leave no durable upload", async () => {
  const f = await fixture(),
    storage = new LocalStorage(directory),
    app = await buildApp(db.config, new Map(), undefined, { storage });
  const headers = {
    origin: db.config.widgetUrl,
    authorization: `Bearer ${f.session.token}`,
  };
  try {
    const form = multipart(await image(), {
      conversation_id: f.created.conversation.id,
    });
    const uploaded = await app.inject({
      method: "POST",
      url: "/api/v1/widget/attachments",
      headers: { ...headers, "content-type": form.type },
      payload: form.payload,
    });
    expect(uploaded.statusCode).toBe(202);
    const row = (
      await db.root.query(
        "SELECT conversation_id FROM attachments WHERE id=$1",
        [uploaded.json().id],
      )
    ).rows[0];
    expect(row.conversation_id).toBe(f.created.conversation.id);
    const before = Number(
      (
        await db.root.query(
          "SELECT count(*) AS n FROM attachments WHERE workspace_id=$1",
          [f.actor.workspaceId],
        )
      ).rows[0].n,
    );
    const invalid = multipart(await image(), { forbidden: "hidden" });
    const rejected = await app.inject({
      method: "POST",
      url: "/api/v1/widget/attachments",
      headers: { ...headers, "content-type": invalid.type },
      payload: invalid.payload,
    });
    expect(rejected.statusCode).toBe(422);
    expect(
      Number(
        (
          await db.root.query(
            "SELECT count(*) AS n FROM attachments WHERE workspace_id=$1",
            [f.actor.workspaceId],
          )
        ).rows[0].n,
      ),
    ).toBe(before);
    const huge = multipart(Buffer.alloc(5 * 1024 * 1024 + 1));
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/widget/attachments",
          headers: { ...headers, "content-type": huge.type },
          payload: huge.payload,
        })
      ).statusCode,
    ).toBe(413);
    expect(
      Number(
        (
          await db.root.query(
            "SELECT count(*) AS n FROM attachments WHERE workspace_id=$1",
            [f.actor.workspaceId],
          )
        ).rows[0].n,
      ),
    ).toBe(before);
  } finally {
    await app.close();
  }
});

class SlowStorage extends LocalStorage {
  slowKey?: string;
  override async open(key: string, options?: StorageOptions) {
    if (key !== this.slowKey) return super.open(key, options);
    let timer: ReturnType<typeof setInterval> | undefined,
      closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      options?.signal?.removeEventListener("abort", close);
    };
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64));
        timer = setInterval(() => {
          if (!closed) controller.enqueue(new Uint8Array(64));
        }, 100);
        options?.signal?.addEventListener(
          "abort",
          () => {
            close();
            controller.error(new Error("ABORTED"));
          },
          { once: true },
        );
      },
      cancel: close,
    });
  }
}

test("private content streams close within one second of deletion and image metadata survives duplicate ACK and scrollback", async () => {
  const f = await fixture();
  const storage = new SlowStorage(directory),
    service = new AttachmentService(db.pool, storage);
  const bytes = await image(),
    uploaded = await service.upload(
      f.visitor,
      new ReadableStream({
        start(c) {
          c.enqueue(bytes);
          c.close();
        },
      }),
      { mime: "image/png", conversation_id: f.created.conversation.id },
    );
  for (
    let i = 0;
    i < 5 && (await service.get(f.visitor, uploaded.id)).state === "processing";
    i++
  )
    await service.tick(db.jobs);
  const input = {
    client_message_id: randomUUID(),
    body: "",
    attachment_ids: [uploaded.id],
  };
  const result = await f.chat.sendMessage(
    f.visitor,
    f.created.conversation.id,
    input,
  );
  expect(result.message.attachments).toHaveLength(1);
  const duplicate = await f.chat.sendMessage(
    f.visitor,
    f.created.conversation.id,
    input,
  );
  expect(duplicate.message.attachments).toEqual(result.message.attachments);
  expect(
    (await f.chat.getMessages(f.visitor, f.created.conversation.id)).items.at(
      -1,
    ).attachments,
  ).toEqual(result.message.attachments);
  const app = await buildApp(db.config, new Map(), undefined, { storage });
  try {
    const headers = { authorization: `Bearer ${f.session.token}` };
    const normal = await app.inject({
      url: `/api/v1/widget/attachments/${uploaded.id}/content`,
      headers,
    });
    expect(normal.statusCode).toBe(200);
    expect(normal.headers["cache-control"]).toContain("no-store");
    expect(normal.headers["x-content-type-options"]).toBe("nosniff");
    expect(normal.headers["content-type"]).toContain("image/");
    storage.slowKey = (
      await service.authorizeContent(f.visitor, uploaded.id)
    ).key;
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(
        `${address}/api/v1/widget/attachments/${uploaded.id}/content`,
        { headers },
      ),
      reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await db.root.query("UPDATE visitors SET deleted_at=now()WHERE id=$1", [
      f.visitor.visitorId,
    ]);
    const started = Date.now();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          try {
            while (!(await reader.read()).done) {}
          } catch {}
        })(),
        new Promise((_, reject) => {
          deadline = setTimeout(
            () => reject(new Error("Deleted content continued streaming")),
            1500,
          );
        }),
      ]);
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      clearTimeout(deadline);
      await reader.cancel().catch(() => {});
    }
    expect([401, 404]).toContain(
      (
        await app.inject({
          url: `/api/v1/widget/attachments/${uploaded.id}/content`,
          headers,
        })
      ).statusCode,
    );
  } finally {
    await app.close();
    await service.stop();
  }
});

test("a delayed successful authorization cannot extend the one-second deletion barrier", async () => {
  const f = await fixture(),
    storage = new SlowStorage(directory),
    processing = new AttachmentService(db.pool, storage);
  const bytes = await image(),
    uploaded = await processing.upload(
      f.visitor,
      new ReadableStream({
        start(c) {
          c.enqueue(bytes);
          c.close();
        },
      }),
      { mime: "image/png" },
    );
  for (
    let i = 0;
    i < 5 &&
    (await processing.get(f.visitor, uploaded.id)).state === "processing";
    i++
  )
    await processing.tick(db.jobs);
  storage.slowKey = (
    await processing.authorizeContent(f.visitor, uploaded.id)
  ).key;
  let hit!: () => void;
  const read = new Promise<void>((resolve) => {
    hit = resolve;
  });
  class HeldAuthorization extends AttachmentService {
    calls = 0;
    override async authorizeContent(actor: Actor, id: string) {
      const n = ++this.calls;
      try {
        const result = await super.authorizeContent(actor, id);
        if (n === 3) {
          hit();
          await new Promise((resolve) => setTimeout(resolve, 650));
        }
        return result;
      } catch (error) {
        if (n >= 4) await new Promise((resolve) => setTimeout(resolve, 900));
        throw error;
      }
    }
  }
  const app = await buildApp(db.config, new Map(), undefined, {
    storage,
    attachmentService: new HeldAuthorization(db.pool, storage),
  });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 }),
      response = await fetch(
        `${address}/api/v1/widget/attachments/${uploaded.id}/content`,
        { headers: { authorization: `Bearer ${f.session.token}` } },
      );
    reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    const ended = (async () => {
      try {
        while (!(await reader!.read()).done) {}
      } catch {}
    })();
    await read;
    await db.root.query("UPDATE visitors SET deleted_at=now()WHERE id=$1", [
      f.visitor.visitorId,
    ]);
    const started = Date.now();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        ended,
        new Promise((_, reject) => {
          deadline = setTimeout(
            () => reject(new Error("Authorization barrier never closed")),
            2500,
          );
        }),
      ]);
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      clearTimeout(deadline);
    }
  } finally {
    await reader?.cancel().catch(() => {});
    await app.close();
    await processing.stop();
  }
});
