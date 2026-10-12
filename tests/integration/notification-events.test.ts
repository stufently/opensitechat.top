import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";

const db = attachmentDatabase();
beforeAll(() => db.start());
afterAll(() => db.stop());

test("assignment records the current originating member privately for notification recipient exclusion", async () => {
  const owner = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(owner.actor, {
    name: "Notification events",
    origin: "http://localhost:5173",
  });
  const visitors = new VisitorService(db.pool, db.auth, db.config);
  const session = await visitors.createSession(
    site.public_key,
    "http://localhost:5173",
  );
  const visitor = await visitors.authenticate(session.token);
  const chat = new ConversationsService(db.pool);
  const initial = await chat.createConversation(
    visitor,
    {
      first_message: {
        client_message_id: randomUUID(),
        body: "Hello",
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  await chat.assign(
    owner.actor,
    initial.conversation.id,
    owner.actor.membershipId,
    initial.conversation.version,
  );
  const memberEvents = await chat.getEvents(
    owner.actor,
    initial.conversation.id,
    "0",
  );
  const memberEvent = memberEvents.items.find(
    (event) => event.type === "conversation.assigned",
  );
  expect(memberEvent!.payload.originating_membership_id).toBe(
    owner.actor.membershipId,
  );
  expect(memberEvent!.payload.assignee_membership_id).toBe(
    owner.actor.membershipId,
  );
  const visitorEvents = await chat.getEvents(
    visitor,
    initial.conversation.id,
    "0",
  );
  expect(
    visitorEvents.items.find((event) => event.type === "conversation.assigned")!
      .payload,
  ).toEqual({ assigned: true });
});
