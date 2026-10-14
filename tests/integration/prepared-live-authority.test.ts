import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, test } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";

test("reused generic session and typing plans preserve live tenant, audience and revocation decisions", async () => {
  const db = attachmentDatabase();
  const tenant = new Pool({ connectionString: db.config.tenantUrl, max: 1 });
  const auth = new Pool({ connectionString: db.config.authUrl, max: 1 });
  try {
    await db.start();
    await tenant.query("SET plan_cache_mode='force_generic_plan'");
    await auth.query("SET plan_cache_mode='force_generic_plan'");
    const owners = [(await db.member()).actor, (await db.member()).actor];
    const visitors = new VisitorService(tenant, auth, db.config);
    const chat = new ConversationsService(tenant);
    const fixtures = [];
    for (const owner of owners) {
      const site = await new WorkspacesService(tenant).createSite(owner, {
        name: "Generic",
        origin: "https://generic.example.test",
      });
      const session = await visitors.createSession(
        site.public_key,
        "https://generic.example.test",
      );
      const actor = await visitors.authenticate(session.token);
      const conversation = await chat.createConversation(
        actor,
        {
          first_message: {
            client_message_id: randomUUID(),
            body: "Plan scope",
            attachment_ids: [],
          },
        },
        randomUUID(),
      );
      fixtures.push({
        owner,
        site,
        session,
        actor,
        conversation: conversation.conversation.id,
      });
    }
    const a = fixtures[0]!,
      b = fixtures[1]!;
    await chat.updateTyping(a.actor, a.conversation, { active: true });
    await chat.updateTyping(a.owner, a.conversation, {
      active: true,
      visibility: "private",
    });
    for (let i = 0; i < 8; i++) {
      for (const f of fixtures)
        expect(await visitors.authenticate(f.session.token)).toMatchObject({
          workspaceId: f.owner.workspaceId,
          visitorId: f.actor.visitorId,
        });
      expect(await chat.getTyping(a.owner, a.conversation)).toEqual({
        peer: true,
      });
      expect(await chat.getTyping(a.actor, a.conversation)).toEqual({
        peer: false,
      });
      expect(await chat.getTyping(b.actor, b.conversation)).toEqual({
        peer: false,
      });
      expect(await chat.getTyping(b.owner, b.conversation)).toEqual({
        peer: false,
      });
    }
    await expect(chat.getTyping(b.actor, a.conversation)).rejects.toMatchObject(
      { status: 404 },
    );
    await expect(
      chat.updateTyping(
        { ...a.actor, identityVersion: a.actor.identityVersion + 1 },
        a.conversation,
        { active: true },
      ),
    ).rejects.toMatchObject({ status: 404 });
    // Both locked and unlocked prepared paths survive rollback on this same
    // max:1 backend, and valid calls must still use current values/authority.
    await chat.updateTyping(a.actor, a.conversation, { active: true });
    await chat.updateTyping(a.owner, a.conversation, {
      active: true,
      visibility: "public",
    });
    expect(await chat.getTyping(a.actor, a.conversation)).toEqual({
      peer: true,
    });
    await db.root.query(
      "UPDATE memberships SET state='suspended' WHERE id=$1",
      [a.owner.membershipId],
    );
    expect(await chat.getTyping(a.actor, a.conversation)).toEqual({
      peer: false,
    });
    await db.root.query(
      "UPDATE visitor_sessions SET revoked_at=now() WHERE id=$1",
      [a.actor.sessionId],
    );
    await expect(visitors.authenticate(a.session.token)).rejects.toMatchObject({
      status: 401,
    });
    await expect(chat.getTyping(a.actor, a.conversation)).rejects.toMatchObject(
      { status: 401 },
    );
    await db.root.query("UPDATE workspaces SET mode='saas' WHERE id=$1", [
      b.owner.workspaceId,
    ]);
    await expect(visitors.authenticate(b.session.token)).rejects.toMatchObject({
      status: 401,
    });
    await expect(chat.getTyping(b.actor, b.conversation)).rejects.toMatchObject(
      { status: 401 },
    );
  } finally {
    await Promise.all([tenant.end(), auth.end()]);
    await db.stop();
  }
});
