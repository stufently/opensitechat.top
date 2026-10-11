import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { beforeAll, afterAll, test, expect } from "vitest";
import { testConfig } from "../../packages/test-support/src/config.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
import { migrate } from "../../packages/db/src/migrate.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";

const c = testConfig();
const pool = new Pool({ connectionString: c.tenantUrl });
const auth = new Pool({ connectionString: c.authUrl });
const chat = new ConversationsService(pool);
const visitors = new VisitorService(pool, auth, c);
beforeAll(() =>
  migrate(c.migrationUrl, [c.tenantUrl, c.authUrl, c.jobUrl, c.realtimeUrl]),
);
afterAll(async () => {
  await pool.end();
  await auth.end();
});
async function fixture() {
  const owner = await memberFixture();
  const site = await new WorkspacesService(pool).createSite(owner.actor, {
    name: "Receipts",
    origin: "http://localhost:5173",
  });
  const session = await visitors.createSession(
    site.public_key,
    "http://localhost:5173",
  );
  const visitor = await visitors.authenticate(session.token);
  const initial = await chat.createConversation(
    visitor,
    {
      first_message: {
        client_message_id: randomUUID(),
        body: "First",
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  return { owner, visitor, site, initial };
}

test("member receipts map notes to public cursors, remain monotonic and never advance event heads", async () => {
  const f = await fixture();
  const note = await chat.sendMessage(
    f.owner.actor,
    f.initial.conversation.id,
    {
      client_message_id: randomUUID(),
      body: "PRIVATE",
      visibility: "private",
      attachment_ids: [],
      expected_version: f.initial.conversation.version,
    },
  );
  const reply = await chat.sendMessage(
    f.owner.actor,
    f.initial.conversation.id,
    {
      client_message_id: randomUUID(),
      body: "Reply",
      attachment_ids: [],
      expected_version: note.conversation.version,
    },
  );
  const id = reply.conversation.id;
  await chat.updateReceipts(f.owner.actor, id, {
    delivered_seq: "3",
    read_seq: "2",
  });
  expect(await chat.getReceipts(f.visitor, id)).toEqual({
    peer: { delivered_public_seq: "2", read_public_seq: "1" },
    own: { delivered_public_seq: "0", read_public_seq: "0" },
  });
  await chat.updateReceipts(f.owner.actor, id, {
    delivered_seq: "1",
    read_seq: "1",
  });
  expect((await chat.getReceipts(f.visitor, id)).peer.read_public_seq).toBe(
    "1",
  );
  await Promise.all([
    chat.updateReceipts(f.owner.actor, id, {
      delivered_seq: "3",
      read_seq: "3",
    }),
    chat.updateReceipts(f.owner.actor, id, {
      delivered_seq: "2",
      read_seq: "2",
    }),
  ]);
  expect((await chat.getReceipts(f.visitor, id)).peer).toEqual({
    delivered_public_seq: "2",
    read_public_seq: "2",
  });
  expect(await chat.getConversation(f.owner.actor, id)).toMatchObject({
    next_seq: reply.conversation.next_seq,
    last_public_seq: reply.conversation.last_public_seq,
    version: reply.conversation.version,
  });
  expect(
    (await chat.getEvents(f.visitor, id, "0")).items.map((x) => x.public_seq),
  ).toEqual(["1", "2"]);
});

test("receipts reject future heads, wrong cursor spaces, inverted reads and foreign/revoked identities", async () => {
  const f = await fixture(),
    other = await fixture(),
    id = f.initial.conversation.id;
  await expect(
    chat.updateReceipts(f.visitor, id, {
      delivered_public_seq: "2",
      read_public_seq: "1",
    }),
  ).rejects.toMatchObject({ code: "INVALID_RECEIPT" });
  await expect(
    chat.updateReceipts(f.visitor, id, {
      delivered_public_seq: "0",
      read_public_seq: "1",
    }),
  ).rejects.toMatchObject({ code: "INVALID_RECEIPT" });
  await expect(
    chat.updateReceipts(f.visitor, id, { delivered_seq: "1", read_seq: "1" }),
  ).rejects.toMatchObject({ code: "INVALID_RECEIPT" });
  await expect(
    chat.updateReceipts(f.owner.actor, id, {
      delivered_seq: "9223372036854775808",
      read_seq: "0",
    }),
  ).rejects.toMatchObject({ code: "INVALID_RECEIPT" });
  await expect(
    chat.updateReceipts(other.visitor, id, {
      delivered_public_seq: "1",
      read_public_seq: "1",
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await chat.updateReceipts(f.visitor, id, {
    delivered_public_seq: "1",
    read_public_seq: "1",
  });
  expect((await chat.getReceipts(f.owner.actor, id)).peer).toEqual({
    delivered_public_seq: "1",
    read_public_seq: "1",
  });
  await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
    tx.query("UPDATE visitor_sessions SET revoked_at=now() WHERE id=$1", [
      f.visitor.sessionId,
    ]),
  );
  await expect(
    chat.updateReceipts(f.visitor, id, {
      delivered_public_seq: "1",
      read_public_seq: "1",
    }),
  ).rejects.toMatchObject({ code: "INVALID_SESSION" });
  await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
    tx.query(
      "UPDATE visitors SET deleted_at=now(),identity_version=identity_version+1 WHERE id=$1",
      [f.visitor.visitorId],
    ),
  );
  await expect(chat.getReceipts(f.owner.actor, id)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(
    chat.updateReceipts(f.visitor, id, {
      delivered_public_seq: "1",
      read_public_seq: "1",
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("typing is an expiring snapshot: private notes, expired sessions and internal event cursors stay private", async () => {
  const f = await fixture(),
    id = f.initial.conversation.id;
  await chat.updateTyping(f.owner.actor, id, {
    active: true,
    visibility: "private",
  });
  expect(await chat.getTyping(f.visitor, id)).toEqual({ peer: false });
  await chat.updateTyping(f.owner.actor, id, {
    active: true,
    visibility: "public",
  });
  expect(await chat.getTyping(f.visitor, id)).toEqual({ peer: true });
  await chat.updateTyping(f.visitor, id, { active: true });
  expect(await chat.getTyping(f.owner.actor, id)).toEqual({ peer: true });
  await expect(
    chat.updateTyping(f.visitor, id, { active: true, visibility: "private" }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
    tx.query(
      "UPDATE typing_snapshots SET expires_at=now()-interval'1 second' WHERE conversation_id=$1",
      [id],
    ),
  );
  expect(await chat.getTyping(f.visitor, id)).toEqual({ peer: false });
  expect(await chat.getTyping(f.owner.actor, id)).toEqual({ peer: false });
  await chat.updateTyping(f.owner.actor, id, { active: false });
  await chat.updateTyping(f.visitor, id, { active: true });
  await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
    tx.query("UPDATE visitor_sessions SET revoked_at=now() WHERE id=$1", [
      f.visitor.sessionId,
    ]),
  );
  expect(await chat.getTyping(f.owner.actor, id)).toEqual({ peer: false });
  expect(await chat.getConversation(f.owner.actor, id)).toMatchObject({
    next_seq: "2",
    last_public_seq: "1",
    version: 2,
  });
});

test("scrollback paginates by authorized messages and includes notes only in the member stream", async () => {
  const f = await fixture(),
    id = f.initial.conversation.id;
  const note = await chat.sendMessage(f.owner.actor, id, {
    client_message_id: randomUUID(),
    body: "HIDDEN SCROLLBACK",
    visibility: "private",
    attachment_ids: [],
    expected_version: f.initial.conversation.version,
  });
  const reply = await chat.sendMessage(f.owner.actor, id, {
    client_message_id: randomUUID(),
    body: "Second public",
    attachment_ids: [],
    expected_version: note.conversation.version,
  });
  await chat.sendMessage(f.visitor, id, {
    client_message_id: randomUUID(),
    body: "Third public",
    attachment_ids: [],
  });
  const latest = await chat.getMessages(f.visitor, id, { limit: 2 });
  expect(latest.items.map((x) => x.body)).toEqual([
    "Second public",
    "Third public",
  ]);
  expect(latest.next_before_message_id).toBe(reply.message.id);
  const older = await chat.getMessages(f.visitor, id, {
    limit: 2,
    before_message_id: latest.next_before_message_id!,
  });
  expect(older.items.map((x) => x.body)).toEqual(["First"]);
  expect(older.next_before_message_id).toBeNull();
  expect(
    (
      await chat.getMessages(f.owner.actor, id, {
        limit: 2,
        before_message_id: reply.message.id,
      })
    ).items.map((x) => x.body),
  ).toEqual(["First", "HIDDEN SCROLLBACK"]);
  await expect(
    chat.getMessages(f.visitor, id, { before_message_id: note.message.id }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  const other = await fixture();
  await expect(
    chat.getMessages(f.visitor, id, {
      before_message_id: other.initial.message.id,
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    chat.getMessages(f.visitor, id, { limit: 101 }),
  ).rejects.toMatchObject({ code: "INVALID_LIMIT" });
});
