import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { beforeAll, afterAll, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../apps/api/src/app.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
const db = attachmentDatabase();
let app: FastifyInstance, dir: string;
beforeAll(async () => {
  await db.start();
  dir = await mkdtemp("/var/tmp/osc-widget-history-");
  app = await buildApp({ ...db.config, storagePath: dir }, new Map());
});
afterAll(async () => {
  await app?.close();
  await db.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});
test("widget restores scoped resolved history, prioritizes active conversation and rejects stale session", async () => {
  const owner = (await db.member()).actor,
    site = await new WorkspacesService(db.pool).createSite(owner, {
      name: "Restore feedback",
      origin: db.config.publicUrl,
    }),
    vs = new VisitorService(db.pool, db.auth, db.config),
    session = await vs.createSession(site.public_key, db.config.publicUrl),
    visitor = await vs.authenticate(session.token),
    chat = new ConversationsService(db.pool),
    h = { authorization: `Bearer ${session.token}` },
    url = "/api/v1/widget/conversations/recent";
  const created = await chat.createConversation(
    visitor,
    {
      first_message: {
        body: "Question",
        client_message_id: randomUUID(),
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  const closed = await chat.status(
    owner,
    created.conversation.id,
    "resolved",
    created.conversation.version,
  );
  const restore = await app.inject({ url, headers: h });
  expect(restore.statusCode).toBe(200);
  expect(restore.json()).toMatchObject({
    conversation: { id: closed.id, status: "resolved", resolution_no: 1 },
  });
  expect(
    Object.keys(restore.json().conversation).some((key) =>
      [
        "next_seq",
        "seq",
        "handling_version",
        "visitor_id",
        "workspace_id",
        "assignee_id",
      ].includes(key),
    ),
  ).toBe(false);
  const other = await vs.createSession(site.public_key, db.config.publicUrl);
  expect(
    (
      await app.inject({
        url,
        headers: { authorization: `Bearer ${other.token}` },
      })
    ).json(),
  ).toEqual({ conversation: null });
  const active = await chat.createConversation(
    visitor,
    {
      first_message: {
        body: "Next question",
        client_message_id: randomUUID(),
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  expect((await app.inject({ url, headers: h })).json().conversation.id).toBe(
    active.conversation.id,
  );
  await vs.resetVisitor(visitor);
  expect((await app.inject({ url, headers: h })).statusCode).toBe(401);
});
