import { afterAll, beforeAll, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { startNotificationWorker } from "../../apps/worker/src/handlers/notifications.js";
import { OutboxDispatcher } from "../../packages/adapters/src/queue/outbox.js";
import { PreferencesService } from "../../packages/domain/src/notifications/preferences.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import type { NotificationPort } from "../../packages/domain/src/ports/notifications.js";

const db = attachmentDatabase();
beforeAll(() => db.start());
afterAll(() => db.stop());
test("production notification worker consumes the durable outbox and sends one metadata-only notification", async () => {
  const actor = (await db.member()).actor;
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
  const preferences = new PreferencesService(db.pool, {
    masterKey: db.config.masterKey,
    capabilities: port.capabilities,
  });
  await preferences.update(actor, {
    expected_version: (await preferences.get(actor)).version,
    channels: { email: true, push: false },
  });
  const site = await new WorkspacesService(db.pool).createSite(actor, {
    name: "Worker",
    origin: db.config.publicUrl,
  });
  const visitors = new VisitorService(db.pool, db.auth, db.config);
  const session = await visitors.createSession(
    site.public_key,
    db.config.publicUrl,
  );
  const visitor = await visitors.authenticate(session.token);
  const worker = startNotificationWorker(db.pool, db.jobs, port, db.config);
  const dispatcher = new OutboxDispatcher(db.pool, db.jobs, db.config.jobUrl);
  try {
    await dispatcher.start();
    await dispatcher.consume((tx, event) => worker.service.schedule(tx, event));
    const result = await new ConversationsService(db.pool).createConversation(
      visitor,
      {
        first_message: {
          body: "SECRET body must stay in chat",
          client_message_id: randomUUID(),
          attachment_ids: [],
        },
      },
      randomUUID(),
    );
    await dispatcher.dispatchBatch(100);
    await expect.poll(() => sent.length, { timeout: 10000 }).toBe(1);
    expect(sent[0]).toMatchObject({
      type: "message.created",
      conversation_id: result.conversation.id,
      site_id: site.id,
    });
    expect(JSON.stringify(sent)).not.toContain("SECRET");
    await expect
      .poll(
        async () =>
          (
            await db.root.query(
              "SELECT state FROM notification_deliveries WHERE conversation_id=$1",
              [result.conversation.id],
            )
          ).rows[0]?.state,
      )
      .toBe("sent");
    await dispatcher.dispatchBatch(100);
    expect(sent).toHaveLength(1);
  } finally {
    await dispatcher.stop();
    await worker.stop();
  }
});
