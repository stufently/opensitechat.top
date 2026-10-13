import { expect, test } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { AttachmentService } from "../../packages/domain/src/conversations/attachments.js";
import type { StoragePort } from "../../packages/domain/src/ports/storage.js";
test("privacy writers: put remains durably admitted until real storage settlement", async () => {
  const db = attachmentDatabase();
  await db.start();
  let release!: () => void, started!: () => void;
  const entered = new Promise<void>((r) => (started = r)),
    held = new Promise<void>((r) => (release = r));
  const port: StoragePort = {
    put: async () => {
      started();
      await held;
    },
    delete: async () => {},
    open: async () => new ReadableStream(),
    putStream: async () => {},
  };
  const svc = new AttachmentService(db.pool, port);
  let upload: Promise<unknown> | undefined;
  try {
    const { actor } = await db.member();
    const site = await new WorkspacesService(db.pool).createSite(actor, {
      name: "writer",
      origin: "http://writer.test",
    });
    const visitors = new VisitorService(db.pool, db.auth, db.config);
    const session = await visitors.createSession(
      site.public_key,
      "http://writer.test",
    );
    const visitor = await visitors.authenticate(session.token);
    upload = svc.upload(
      visitor,
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array([1, 2, 3]));
          c.close();
        },
      }),
      { mime: "image/png" },
    );
    await entered;
    const rows = (
      await db.root.query(
        "SELECT state,object_key FROM attachment_writers WHERE workspace_id=$1",
        [actor.workspaceId],
      )
    ).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe("writing");
    expect(rows[0].object_key).toMatch(/^quarantine\//);
    release();
    await upload;
    expect(
      (
        await db.root.query(
          "SELECT state FROM attachment_writers WHERE workspace_id=$1",
          [actor.workspaceId],
        )
      ).rows[0].state,
    ).toBe("settled");
  } finally {
    release();
    await upload?.catch(() => {});
    await svc.stop();
    await db.stop();
  }
}, 60000);
