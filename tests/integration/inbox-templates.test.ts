import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { beforeAll, afterAll, test, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { TemplatesService } from "../../packages/domain/src/conversations/templates.js";
import { InboxService } from "../../packages/domain/src/conversations/inbox.js";
const db = attachmentDatabase(),
  c = db.config,
  pool = db.pool,
  auth = db.auth;
const inbox = new InboxService(pool, c.hashingKey),
  templates = new TemplatesService(pool);
beforeAll(() => db.start());
afterAll(() => db.stop());
async function fixture() {
  const { actor } = await db.member();
  const site = await new WorkspacesService(pool).createSite(actor, {
    name: "Inbox",
    origin: "http://localhost:4000",
  });
  const vs = new VisitorService(pool, auth, c);
  const session = await vs.createSession(
    site.public_key,
    "http://localhost:4000",
  );
  const visitor = await vs.authenticate(session.token);
  const chat = new ConversationsService(pool);
  const created = await chat.createConversation(
    visitor,
    {
      first_message: {
        body: "Public welcome",
        client_message_id: randomUUID(),
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  return { actor, site, visitor, chat, ...created };
}
test("templates enforce current role, optimistic version and safe contact-name fallback without auto-send", async () => {
  const f = await fixture();
  const t = await templates.create(f.actor, {
    title: "Welcome",
    shortcut: "welcome",
    body: "Hello {{name}}",
    site_id: f.site.id,
  });
  expect((await templates.preview(f.actor, t.id, f.conversation.id)).body).toBe(
    "Hello there",
  );
  const agent = (await db.member("agent", f.actor.workspaceId)).actor;
  await expect(
    templates.create(agent, {
      title: "Denied",
      shortcut: "denied",
      body: "No",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    templates.update(f.actor, t.id, { body: "Changed" }, 999),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  expect(
    (await templates.list(agent, {})).some((x: any) => x.id === t.id),
  ).toBe(true);
  expect(
    (await f.chat.getEvents(f.visitor, f.conversation.id, "0")).items,
  ).toHaveLength(1);
  await templates.delete(f.actor, t.id, t.version);
  expect(await templates.list(f.actor, {})).toHaveLength(0);
});
test("inbox separates private preview, counts unread messages excluding own/state, and binds signed cursors to filters", async () => {
  const f = await fixture();
  await f.chat.sendMessage(f.actor, f.conversation.id, {
    body: "Secret note",
    visibility: "private",
    expected_version: f.conversation.version,
    client_message_id: randomUUID(),
    attachment_ids: [],
  });
  const page = await inbox.list(f.actor, { limit: 1 });
  expect(page.items[0].latest_public_preview.body).toBe("Public welcome");
  expect(page.items[0].unseen_count).toBe(1);
  expect(page.items[0].contact.version).toBe(1);
  const tag = await inbox.createTag(f.actor, {
    name: " Priority ",
    color: "#ff0000",
  });
  await expect(
    inbox.createTag(f.actor, { name: "priority", color: "#000000" }),
  ).rejects.toMatchObject({ code: "TAG_EXISTS" });
  const current = await f.chat.getConversation(f.actor, f.conversation.id);
  await inbox.setTags(f.actor, current.id, [tag.id], current.version);
  expect((await inbox.list(f.actor, { tag_ids: [tag.id] })).items).toHaveLength(
    1,
  );
  const contact = page.items[0].contact;
  await inbox.updateContact(
    f.actor,
    contact.id,
    { name: " Ada ", email: "ADA@EXAMPLE.TEST" },
    contact.version,
  );
  const updated = await inbox.contact(f.actor, contact.id);
  expect(updated!.name).toBe("Ada");
  expect(updated!.email).toBe("ada@example.test");
  await expect(
    inbox.updateContact(
      f.actor,
      contact.id,
      { name: "stale" },
      contact.version,
    ),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
});
test("signed keyset cursors bind actor, kind and normalized filters; all requested tags are required and malformed filters are domain errors", async () => {
  const f = await fixture();
  const vs = new VisitorService(pool, auth, c);
  const session = await vs.createSession(
    f.site.public_key,
    "http://localhost:4000",
  );
  const visitor = await vs.authenticate(session.token);
  await f.chat.createConversation(
    visitor,
    {
      first_message: {
        body: "Second",
        attachment_ids: [],
        client_message_id: randomUUID(),
      },
    },
    randomUUID(),
  );
  const first = await inbox.list(f.actor, { limit: 1 });
  expect(first.next_cursor).toBeTruthy();
  expect(
    JSON.parse(
      Buffer.from(first.next_cursor!.split(".")[0]!, "base64url").toString(),
    ).t,
  ).toMatch(/^\d{4}-\d\d-\d\dT/);
  const second = await inbox.list(f.actor, {
    limit: 1,
    cursor: first.next_cursor!,
  });
  expect(second.items[0].id).not.toBe(first.items[0].id);
  const contactPage = await inbox.contacts(f.actor, { limit: 1 });
  const contactNext = await inbox.contacts(f.actor, {
    limit: 1,
    cursor: contactPage.next_cursor!,
  });
  expect(contactNext.items[0]!.id).not.toBe(contactPage.items[0]!.id);
  await expect(
    inbox.list(f.actor, {
      limit: 1,
      status: "resolved",
      cursor: first.next_cursor!,
    }),
  ).rejects.toMatchObject({ code: "INVALID_CURSOR" });
  await expect(
    inbox.contacts(f.actor, { limit: 1, cursor: first.next_cursor! }),
  ).rejects.toMatchObject({ code: "INVALID_CURSOR" });
  const other = (await db.member("agent", f.actor.workspaceId)).actor;
  await expect(
    inbox.list(other, { limit: 1, cursor: first.next_cursor! }),
  ).rejects.toMatchObject({ code: "INVALID_CURSOR" });
  const tag = await inbox.createTag(f.actor, {
    name: "Present",
    color: "#123456",
  });
  await inbox.setTags(
    f.actor,
    f.conversation.id,
    [tag.id],
    f.conversation.version,
  );
  expect(
    (await inbox.list(f.actor, { tag_ids: [tag.id, randomUUID()] })).items,
  ).toHaveLength(0);
  await expect(inbox.list(f.actor, { tag_ids: ["aaa"] })).rejects.toMatchObject(
    { code: "INVALID_FILTER" },
  );
  await expect(
    inbox.contacts(f.actor, { site_id: "aaa" }),
  ).rejects.toMatchObject({ code: "INVALID_FILTER" });
});
test("Unicode template limit counts code points and malformed runtime bodies return domain errors", async () => {
  const f = await fixture();
  const t = await templates.create(f.actor, {
    title: "Emoji",
    shortcut: "emoji",
    body: "😀".repeat(8000),
  });
  expect([...t.body]).toHaveLength(8000);
  await expect(
    templates.create(f.actor, {
      title: "Bad",
      shortcut: "bad",
      body: 42,
    } as any),
  ).rejects.toMatchObject({ code: "INVALID_TEMPLATE" });
});
test("tag update/delete preserve optimistic versions and invalidate conversations whose bindings are deleted", async () => {
  const f = await fixture();
  const tag = await inbox.createTag(f.actor, {
    name: "Mutable",
    color: "#123456",
  });
  const bound = await inbox.setTags(
    f.actor,
    f.conversation.id,
    [tag.id],
    f.conversation.version,
  );
  const changed = await inbox.updateTag(
    f.actor,
    tag.id,
    { name: "Changed", color: "#ABCDEF" },
    tag.version,
  );
  expect(changed.color).toBe("#abcdef");
  await expect(
    inbox.deleteTag(f.actor, tag.id, tag.version),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  await inbox.deleteTag(f.actor, tag.id, changed.version);
  const result = await inbox.get(f.actor, f.conversation.id);
  expect(result.tags).toHaveLength(0);
  expect(result.version).toBe(bound.version + 1);
});
test("contact changes reset verified email, clear names, paginate independently and revalidate effective permissions", async () => {
  const f = await fixture();
  const contact = (await inbox.get(f.actor, f.conversation.id)).contact;
  await inbox.updateContact(
    f.actor,
    contact.id,
    { name: "Ada", email: "first@example.test" },
    contact.version,
  );
  const { withTenant } = await import(
    "../../packages/db/src/tenant-transaction.js"
  );
  await withTenant(pool, f.actor.workspaceId, (tx) =>
    tx.query("UPDATE contacts SET email_verified_at=now()WHERE id=$1", [
      contact.id,
    ]),
  );
  const verified = await inbox.contact(f.actor, contact.id);
  expect(verified!.email_verified).toBe(true);
  const updated = await inbox.updateContact(
    f.actor,
    contact.id,
    { name: null, email: "second@example.test" },
    verified!.version,
  );
  expect(updated!.name).toBeNull();
  expect(updated!.email_verified).toBe(false);
  await withTenant(pool, f.actor.workspaceId, (tx) =>
    tx.query("UPDATE memberships SET role='agent'WHERE id=$1", [
      f.actor.membershipId,
    ]),
  );
  expect(
    (await inbox.get(f.actor, f.conversation.id)).permissions.manage_templates,
  ).toBe(false);
  await expect(
    templates.create(f.actor, {
      title: "Denied current",
      shortcut: "denied-current",
      body: "Denied",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  const foreign = await fixture();
  await expect(
    templates.preview(
      f.actor,
      (
        await templates.create(foreign.actor, {
          title: "Foreign",
          shortcut: "foreign",
          body: "Foreign",
        })
      ).id,
      f.conversation.id,
    ),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});
test.each(["create", "update"] as const)(
  "template %s rejects shortcut collisions across global and site scopes within one workspace",
  async (operation) => {
    const f = await fixture();
    await templates.create(f.actor, {
      title: "Global",
      shortcut: "Shared",
      body: "Global",
    });
    const input = {
      site_id: f.site.id,
      title: "Site",
      shortcut: operation === "create" ? "SHARED" : "Different",
      body: "Site",
    };
    if (operation === "create")
      await expect(templates.create(f.actor, input)).rejects.toMatchObject({
        code: "TEMPLATE_EXISTS",
      });
    else {
      const siteTemplate = await templates.create(f.actor, input);
      await expect(
        templates.update(
          f.actor,
          siteTemplate.id,
          { shortcut: "sHaReD" },
          siteTemplate.version,
        ),
      ).rejects.toMatchObject({ code: "TEMPLATE_EXISTS" });
    }
  },
);
test("workspace shortcut migration rejects existing collisions with an actionable error and preserves both templates", async () => {
  const { readFile } = await import("node:fs/promises");
  const f = await fixture();
  const client = await db.root.connect();
  try {
    await client.query("BEGIN");
    await client.query("DROP INDEX canned_reply_workspace_shortcut_unique");
    await client.query(
      "CREATE UNIQUE INDEX canned_reply_shortcut_unique ON canned_replies(workspace_id,COALESCE(site_id,'00000000-0000-0000-0000-000000000000'::uuid),lower(shortcut))",
    );
    await client.query(
      "INSERT INTO canned_replies(workspace_id,site_id,title,shortcut,body)VALUES($1,NULL,'Global','Collision','Original one'),($1,$2,'Site','COLLISION','Original two')",
      [f.actor.workspaceId, f.site.id],
    );
    await client.query("SAVEPOINT before_migration");
    await expect(
      client.query(
        await readFile(
          "packages/db/migrations/0018-template-workspace-shortcuts.sql",
          "utf8",
        ),
      ),
    ).rejects.toMatchObject({
      code: "23505",
      message: expect.stringContaining("resolve template shortcuts"),
    });
    await client.query("ROLLBACK TO SAVEPOINT before_migration");
    expect(
      (
        await client.query(
          "SELECT shortcut,body FROM canned_replies WHERE workspace_id=$1 ORDER BY body",
          [f.actor.workspaceId],
        )
      ).rows,
    ).toEqual([
      { shortcut: "Collision", body: "Original one" },
      { shortcut: "COLLISION", body: "Original two" },
    ]);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});
