import { beforeAll, afterAll, test, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "../../packages/db/src/migrate.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
const c = testConfig(),
  pool = new Pool({ connectionString: c.tenantUrl, max: 20 }),
  auth = new Pool({ connectionString: c.authUrl });
let visitors: VisitorService, chat: ConversationsService;
beforeAll(async () => {
  await migrate(c.migrationUrl, [
    c.tenantUrl,
    c.authUrl,
    c.jobUrl,
    c.realtimeUrl,
  ]);
  visitors = new VisitorService(pool, auth, c);
  chat = new ConversationsService(pool);
});
afterAll(async () => {
  await pool.end();
  await auth.end();
});
async function fixture() {
  const owner = await memberFixture(),
    site = await new WorkspacesService(pool).createSite(owner.actor, {
      name: "Test",
      origin: "http://localhost:5173",
    });
  const session = await visitors.createSession(
    site.public_key,
    "http://localhost:5173",
  );
  return {
    owner,
    site,
    session,
    visitor: await visitors.authenticate(session.token),
  };
}
test("concurrent creation and repeated message requests have one durable effect; changed body conflicts", async () => {
  const f = await fixture(),
    key = randomUUID(),
    mid = randomUUID(),
    input = {
      first_message: {
        client_message_id: mid,
        body: "First",
        attachment_ids: [],
      },
    };
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      chat.createConversation(f.visitor, input, key),
    ),
  );
  expect(new Set(results.map((x) => x.conversation.id)).size).toBe(1);
  const id = results[0]!.conversation.id;
  await expect(
    chat.createConversation(
      f.visitor,
      {
        first_message: {
          ...input.first_message,
          client_message_id: randomUUID(),
        },
      },
      key,
    ),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  const command = {
    client_message_id: randomUUID(),
    body: "Second",
    attachment_ids: [],
  };
  const sent = await Promise.all(
    Array.from({ length: 10 }, () => chat.sendMessage(f.visitor, id, command)),
  );
  expect(new Set(sent.map((x) => x.message.id)).size).toBe(1);
  await expect(
    chat.sendMessage(f.visitor, id, { ...command, body: "Changed" }),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  const history = await chat.getEvents(f.visitor, id, "0");
  expect(
    history.items.filter((x) => x.type === "message.created"),
  ).toHaveLength(2);
});
test("private note does not consume public cursor or appear for visitors and another visitor cannot read the dialog", async () => {
  const f = await fixture(),
    created = await chat.createConversation(
      f.visitor,
      {
        first_message: {
          client_message_id: randomUUID(),
          body: "Hello",
          attachment_ids: [],
        },
      },
      randomUUID(),
    );
  const id = created.conversation.id;
  await chat.sendMessage(f.owner.actor, id, {
    client_message_id: randomUUID(),
    body: "SECRET NOTE",
    attachment_ids: [],
    visibility: "private",
    expected_version: created.conversation.version,
  });
  const current = await chat.getConversation(f.owner.actor, id);
  await chat.sendMessage(f.owner.actor, id, {
    client_message_id: randomUUID(),
    body: "Public reply",
    attachment_ids: [],
    expected_version: current.version,
  });
  const events = await chat.getEvents(f.visitor, id, "0");
  expect(JSON.stringify(events)).not.toContain("SECRET NOTE");
  expect(events.items.map((x) => x.public_seq)).toEqual(["1", "2"]);
  expect(events.items[1]!.payload.message.seq).toBeUndefined();
  const other = await visitors.createSession(
    f.site.public_key,
    "http://localhost:5173",
  );
  await expect(
    chat.getEvents(await visitors.authenticate(other.token), id, "0"),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  const otherTenant = await memberFixture();
  await expect(
    chat.getConversation(otherTenant.actor, id),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});
test("two operators taking the same version yield one assignee and reopening cannot violate the single active conversation rule", async () => {
  const f = await fixture(),
    agent = await memberFixture("agent", f.owner.actor.workspaceId);
  const r = await chat.createConversation(
    f.visitor,
    {
      first_message: {
        client_message_id: randomUUID(),
        body: "Hello",
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  const taken = await Promise.allSettled([
    chat.assign(
      f.owner.actor,
      r.conversation.id,
      f.owner.actor.membershipId,
      r.conversation.version,
    ),
    chat.assign(
      agent.actor,
      r.conversation.id,
      agent.actor.membershipId,
      r.conversation.version,
    ),
  ]);
  expect(taken.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  const current = await chat.getConversation(f.owner.actor, r.conversation.id);
  await chat.status(f.owner.actor, current.id, "resolved", current.version);
  await chat.createConversation(
    f.visitor,
    {
      first_message: {
        client_message_id: randomUUID(),
        body: "Another",
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  await expect(
    chat.sendMessage(f.visitor, current.id, {
      client_message_id: randomUUID(),
      body: "Reopen",
      attachment_ids: [],
    }),
  ).rejects.toMatchObject({ code: "ACTIVE_CONVERSATION_EXISTS" });
});
test("a private note preserves a resolved conversation and a public staff reply cannot reopen it while another is active", async () => {
  const f = await fixture(),
    created = await chat.createConversation(
      f.visitor,
      {
        first_message: {
          client_message_id: randomUUID(),
          body: "First",
          attachment_ids: [],
        },
      },
      randomUUID(),
    );
  const closed = await chat.status(
    f.owner.actor,
    created.conversation.id,
    "resolved",
    created.conversation.version,
  );
  await chat.createConversation(
    f.visitor,
    {
      first_message: {
        client_message_id: randomUUID(),
        body: "Second dialog",
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  const note = await chat.sendMessage(f.owner.actor, closed.id, {
    client_message_id: randomUUID(),
    body: "Internal follow-up",
    visibility: "private",
    attachment_ids: [],
    expected_version: closed.version,
  });
  expect(note.conversation.status).toBe("resolved");
  await expect(
    chat.sendMessage(f.owner.actor, closed.id, {
      client_message_id: randomUUID(),
      body: "Public follow-up",
      attachment_ids: [],
      expected_version: note.conversation.version,
    }),
  ).rejects.toMatchObject({ code: "ACTIVE_CONVERSATION_EXISTS" });
});
