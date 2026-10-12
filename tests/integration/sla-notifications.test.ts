import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, expect, test } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { SLAService } from "../../packages/domain/src/reporting/sla.js";
import { PreferencesService } from "../../packages/domain/src/notifications/preferences.js";
import { NotificationService } from "../../packages/domain/src/notifications/service.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import type { NotificationPort } from "../../packages/domain/src/ports/notifications.js";
const db = attachmentDatabase();
const sent: unknown[] = [];
const port: NotificationPort = {
  capabilities: { email: true, push: false },
  allowsPushEndpoint: () => false,
  email: async (input) => {
    sent.push(input);
    return { status: "sent" };
  },
  push: async () => ({ status: "permanent", code: "UNAVAILABLE" }),
};
const service = new NotificationService(db.pool, port, db.config),
  prefs = new PreferencesService(db.pool, {
    masterKey: db.config.masterKey,
    capabilities: port.capabilities,
  });
beforeAll(() => db.start());
afterAll(async () => {
  await service.stop();
  await db.stop();
});
test("internal SLA events notify fresh Admins even for assigned chats, suppress revoked role and never carry text", async () => {
  const owner = (await db.member()).actor,
    admin = (await db.member("admin", owner.workspaceId)).actor,
    agent = (await db.member("agent", owner.workspaceId)).actor;
  for (const actor of [owner, admin, agent]) {
    const prior = await prefs.get(actor);
    await prefs.update(actor, {
      expected_version: prior.version,
      channels: { email: true, push: false },
      event_types: ["sla.breached", "sla.escalated"],
    });
  }
  const site = await new WorkspacesService(db.pool).createSite(owner, {
      name: "SLA",
      origin: db.config.publicUrl,
    }),
    vs = new VisitorService(db.pool, db.auth, db.config),
    session = await vs.createSession(site.public_key, db.config.publicUrl),
    visitor = await vs.authenticate(session.token),
    chat = new ConversationsService(db.pool),
    created = await chat.createConversation(
      visitor,
      {
        first_message: {
          body: "PRIVATE_SLA_CANARY",
          client_message_id: randomUUID(),
          attachment_ids: [],
        },
      },
      randomUUID(),
    );
  await chat.assign(
    owner,
    created.conversation.id,
    agent.membershipId,
    created.conversation.version,
  );
  const cycle = (
    await db.root.query(
      "SELECT * FROM service_cycles WHERE conversation_id=$1",
      [created.conversation.id],
    )
  ).rows[0];
  await new SLAService(db.pool).scanWorkspace(
    owner.workspaceId,
    new Date(cycle.opened_at.getTime() + 241000),
  );
  const events = await withTenant(db.pool, owner.workspaceId, async (tx) => {
    const rows = (
      await tx.query(
        "SELECT * FROM outbox_events WHERE aggregate_id=$1 AND event_type LIKE 'sla.%' ORDER BY event_type",
        [created.conversation.id],
      )
    ).rows;
    for (const event of rows) {
      await service.schedule(tx, event);
      await service.schedule(tx, event);
    }
    return rows;
  });
  expect(events).toHaveLength(2);
  const deliveries = (
    await db.root.query(
      "SELECT membership_id,event_type FROM notification_deliveries WHERE conversation_id=$1",
      [created.conversation.id],
    )
  ).rows;
  expect(deliveries).toHaveLength(4);
  expect(deliveries.some((x) => x.membership_id === agent.membershipId)).toBe(
    false,
  );
  await db.root.query("UPDATE memberships SET role='agent' WHERE id=$1", [
    admin.membershipId,
  ]);
  for (let i = 0; i < 4; i++) {
    const claim = (
      await db.jobs.query("SELECT * FROM claim_notification_job()")
    ).rows[0];
    expect(claim).toBeTruthy();
    await service.process(claim);
  }
  expect(sent).toHaveLength(2);
  expect(JSON.stringify(sent)).not.toContain("PRIVATE_SLA_CANARY");
  expect(JSON.stringify(sent)).toContain("/inbox?");
  const visible = await chat.getEvents(visitor, created.conversation.id, "0");
  expect(
    visible.items.some((event: any) => event.type.startsWith("sla.")),
  ).toBe(false);
});
