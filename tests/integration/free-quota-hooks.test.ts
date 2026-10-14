import { verifySaaSFixtureOrigin } from "../fixtures/verified-saas-origin.js";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { RetentionService } from "../../packages/domain/src/privacy/retention.js";
import { attachmentDatabase } from "../portability/helpers/database.js";

const db = attachmentDatabase();
beforeAll(() => db.start(), 120_000);
afterAll(() => db.stop(), 60_000);

async function fixture() {
  const owner = (await db.member()).actor;
  await db.root.query("UPDATE workspaces SET mode='saas' WHERE id=$1", [
    owner.workspaceId,
  ]);
  const site = await new WorkspacesService(db.pool).createSite(owner, {
    name: "Hooks",
    origin: "https://quota-hooks.example.test",
  });
  await verifySaaSFixtureOrigin(
    db,
    owner,
    site.id,
    "https://quota-hooks.example.test",
  );
  const identity = new VisitorService(db.pool, db.auth, db.config);
  const session = await identity.createSession(
    site.public_key,
    "https://quota-hooks.example.test",
  );
  const visitor = await identity.authenticate(session.token);
  const chat = new ConversationsService(db.pool);
  const input = {
    first_message: {
      client_message_id: randomUUID(),
      body: "Hello",
      attachment_ids: [],
    },
  };
  const key = randomUUID();
  const created = await chat.createConversation(visitor, input, key);
  return { owner, site, identity, visitor, chat, input, key, created };
}

test("canonical create replay and open replies succeed at 500; a rejected new command has no effects", async () => {
  const f = await fixture();
  await withTenant(db.pool, f.owner.workspaceId, (tx) =>
    tx.query(
      "INSERT INTO conversations(workspace_id,site_id,visitor_id,status) SELECT $1,$2,$3,'resolved' FROM generate_series(1,499)",
      [f.owner.workspaceId, f.site.id, f.visitor.visitorId],
    ),
  );
  await expect(
    f.chat.createConversation(f.visitor, f.input, f.key),
  ).resolves.toMatchObject({
    conversation: { id: f.created.conversation.id },
    message: { id: f.created.message.id },
  });
  await expect(
    f.chat.sendMessage(f.visitor, f.created.conversation.id, {
      client_message_id: randomUUID(),
      body: "Existing reply",
      attachment_ids: [],
    }),
  ).resolves.toHaveProperty("message.id");
  const otherSession = await f.identity.createSession(
    f.site.public_key,
    "https://quota-hooks.example.test",
  );
  const other = await f.identity.authenticate(otherSession.token);
  const before = (
    await db.root.query(
      "SELECT (SELECT count(*) FROM messages WHERE workspace_id=$1) AS messages,(SELECT count(*) FROM outbox_events WHERE workspace_id=$1) AS outbox,(SELECT count(*) FROM command_idempotency WHERE workspace_id=$1) AS commands",
      [f.owner.workspaceId],
    )
  ).rows[0];
  const key = randomUUID();
  await expect(
    f.chat.createConversation(
      other,
      {
        first_message: {
          client_message_id: randomUUID(),
          body: "Denied",
          attachment_ids: [],
        },
      },
      key,
    ),
  ).rejects.toMatchObject({ status: 429, code: "QUOTA_EXCEEDED" });
  const after = (
    await db.root.query(
      "SELECT (SELECT count(*) FROM messages WHERE workspace_id=$1) AS messages,(SELECT count(*) FROM outbox_events WHERE workspace_id=$1) AS outbox,(SELECT count(*) FROM command_idempotency WHERE workspace_id=$1) AS commands",
      [f.owner.workspaceId],
    )
  ).rows[0];
  expect(after).toEqual(before);
}, 120_000);

test("a counted resolved conversation reopens at 500 without consuming another dialog", async () => {
  const f = await fixture();
  await f.chat.status(
    f.owner,
    f.created.conversation.id,
    "resolved",
    f.created.conversation.version,
  );
  await withTenant(db.pool, f.owner.workspaceId, (tx) =>
    tx.query(
      "INSERT INTO conversations(workspace_id,site_id,visitor_id,status) SELECT $1,$2,$3,'resolved' FROM generate_series(1,499)",
      [f.owner.workspaceId, f.site.id, f.visitor.visitorId],
    ),
  );
  await expect(
    f.chat.sendMessage(f.visitor, f.created.conversation.id, {
      client_message_id: randomUUID(),
      body: "Resume counted conversation",
      attachment_ids: [],
    }),
  ).resolves.toHaveProperty("message.id");
  expect(
    (
      await db.root.query(
        "SELECT count FROM quota_dialog_months WHERE workspace_id=$1",
        [f.owner.workspaceId],
      )
    ).rows[0].count,
  ).toBe("500");
});

test("public replies stop after seven days at the cap while notes and canonical replay stay available", async () => {
  const f = await fixture();
  await withTenant(db.pool, f.owner.workspaceId, (tx) =>
    tx.query(
      "INSERT INTO conversations(workspace_id,site_id,visitor_id,status) SELECT $1,$2,$3,'resolved' FROM generate_series(1,499)",
      [f.owner.workspaceId, f.site.id, f.visitor.visitorId],
    ),
  );
  await db.root.query(
    "UPDATE quota_dialog_months SET exhausted_at=now()-interval '8 days' WHERE workspace_id=$1",
    [f.owner.workspaceId],
  );
  await expect(
    f.chat.sendMessage(f.visitor, f.created.conversation.id, {
      client_message_id: randomUUID(),
      body: "Too late",
      attachment_ids: [],
    }),
  ).rejects.toMatchObject({ status: 429, code: "QUOTA_EXCEEDED" });
  await expect(
    f.chat.createConversation(f.visitor, f.input, f.key),
  ).resolves.toMatchObject({ message: { id: f.created.message.id } });
  await expect(
    f.chat.sendMessage(f.owner, f.created.conversation.id, {
      client_message_id: randomUUID(),
      body: "Private operational note",
      visibility: "private",
      expected_version: f.created.conversation.version,
      attachment_ids: [],
    }),
  ).resolves.toHaveProperty("message.id");
});

test("a previous UTC month's expired grace cannot block replies or a new month's first dialog", async () => {
  const f = await fixture();
  await db.root.query(
    "UPDATE conversations SET created_at=now()-interval '1 month' WHERE id=$1",
    [f.created.conversation.id],
  );
  await db.root.query(
    "UPDATE quota_dialog_months SET month=to_char(now()-interval '1 month','YYYY-MM'),count=500,exhausted_at=now()-interval '8 days' WHERE workspace_id=$1",
    [f.owner.workspaceId],
  );
  await expect(
    f.chat.sendMessage(f.visitor, f.created.conversation.id, {
      client_message_id: randomUUID(),
      body: "New month reply",
      attachment_ids: [],
    }),
  ).resolves.toHaveProperty("message.id");
  const other = await f.identity.authenticate(
    (
      await f.identity.createSession(
        f.site.public_key,
        "https://quota-hooks.example.test",
      )
    ).token,
  );
  await expect(
    f.chat.createConversation(
      other,
      {
        first_message: {
          client_message_id: randomUUID(),
          body: "First current month dialog",
          attachment_ids: [],
        },
      },
      randomUUID(),
    ),
  ).resolves.toHaveProperty("conversation.id");
  const current = (
    await db.root.query(
      "SELECT count FROM quota_dialog_months WHERE workspace_id=$1 AND month=quota_utc_month(now())",
      [f.owner.workspaceId],
    )
  ).rows[0];
  expect(current.count).toBe("1");
});

test("visitor grace reopens the same dialog without a debit, and late creation links the previous dialog", async () => {
  const f = await fixture();
  await f.chat.status(
    f.owner,
    f.created.conversation.id,
    "resolved",
    f.created.conversation.version,
  );
  await db.root.query(
    "UPDATE conversations SET resolved_at=now()-interval '6 days' WHERE id=$1",
    [f.created.conversation.id],
  );
  const reopened = await f.chat.sendMessage(
    f.visitor,
    f.created.conversation.id,
    {
      client_message_id: randomUUID(),
      body: "Within grace",
      attachment_ids: [],
    },
  );
  expect(reopened.conversation.id).toBe(f.created.conversation.id);
  expect(
    (
      await db.root.query(
        "SELECT count FROM quota_dialog_months WHERE workspace_id=$1",
        [f.owner.workspaceId],
      )
    ).rows[0]?.count,
  ).toBe("1");
  await f.chat.status(
    f.owner,
    reopened.conversation.id,
    "resolved",
    reopened.conversation.version,
  );
  await db.root.query(
    "UPDATE conversations SET resolved_at=now()-interval '8 days' WHERE id=$1",
    [f.created.conversation.id],
  );
  await expect(
    f.chat.sendMessage(f.visitor, f.created.conversation.id, {
      client_message_id: randomUUID(),
      body: "Late",
      attachment_ids: [],
    }),
  ).rejects.toMatchObject({ code: "NEW_CONVERSATION_REQUIRED" });
  const next = await f.chat.createConversation(
    f.visitor,
    {
      first_message: {
        client_message_id: randomUUID(),
        body: "New dialog",
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  expect(next.conversation.previous_id).toBe(f.created.conversation.id);
  expect(
    (
      await db.root.query(
        "SELECT count FROM quota_dialog_months WHERE workspace_id=$1",
        [f.owner.workspaceId],
      )
    ).rows[0]?.count,
  ).toBe("2");
}, 120_000);

test("SaaS acceptance transfers one reserved seat and requires the real stored email verification", async () => {
  const owner = (await db.member()).actor;
  await db.root.query("UPDATE workspaces SET mode='saas' WHERE id=$1", [
    owner.workspaceId,
  ]);
  const invitee = (await db.member()).actor;
  const email = (
    await db.auth.query('SELECT email FROM "user" WHERE id=$1', [
      invitee.userId,
    ])
  ).rows[0].email;
  const service = new WorkspacesService(db.pool);
  const invitation = await service.invite(owner, { email, role: "agent" });
  await expect(
    service.acceptInvite(invitee.userId, email, invitation.token),
  ).rejects.toMatchObject({ code: "EMAIL_VERIFICATION_REQUIRED" });
  await db.auth.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [
    invitee.userId,
  ]);
  await expect(
    service.acceptInvite(invitee.userId, email, invitation.token),
  ).resolves.toEqual({ workspace_id: owner.workspaceId });
  await expect(
    service.invite(owner, {
      email: `${randomUUID()}@example.test`,
      role: "agent",
    }),
  ).rejects.toMatchObject({ status: 429 });
  await expect(
    service.acceptInvite(invitee.userId, email, invitation.token),
  ).rejects.toMatchObject({ code: "INVITATION_INVALID" });
}, 120_000);

test("Free retention rejects extensions beyond 90 and schedules a fourteen-day legacy reduction", async () => {
  const owner = (await db.member()).actor;
  await db.root.query("UPDATE workspaces SET mode='saas' WHERE id=$1", [
    owner.workspaceId,
  ]);
  // This test exercises policy transactions only, so it never invokes the deletion worker dependency.
  const retention = new RetentionService(db.pool, null as never, {
    hashingKey: "quota-retention-test",
  });
  const current = await retention.get(owner);
  expect(current.days).toBe(365);
  expect(current.pending?.days).toBe(90);
  expect(
    Date.parse(current.pending!.delete_after) - Date.now(),
  ).toBeGreaterThan(13 * 86_400_000);
  await expect(
    retention.update(owner, { days: 91, expected_version: current.version }),
  ).rejects.toMatchObject({ status: 429, code: "QUOTA_EXCEEDED" });
}, 120_000);
