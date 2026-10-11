import { beforeAll, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { migrate } from "../../packages/db/src/migrate.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
const c = testConfig(),
  tenant = new Pool({ connectionString: c.tenantUrl }),
  auth = new Pool({ connectionString: c.authUrl }),
  root = new Pool({ connectionString: c.migrationUrl });
beforeAll(() =>
  migrate(c.migrationUrl, [c.tenantUrl, c.authUrl, c.jobUrl, c.realtimeUrl]),
);
afterAll(() => Promise.all([tenant.end(), auth.end(), root.end()]));
test("blocking a visitor invalidates session lookup and prevents cached actors from prolonging it", async () => {
  const owner = await memberFixture(),
    site = await new WorkspacesService(tenant).createSite(owner.actor, {
      name: "Block",
      origin: "http://localhost:5173",
    }),
    service = new VisitorService(tenant, auth, c);
  const session = await service.createSession(
      site.public_key,
      "http://localhost:5173",
    ),
    actor = await service.authenticate(session.token);
  await root.query("UPDATE visitors SET blocked_at=now()WHERE id=$1", [
    actor.visitorId,
  ]);
  await expect(service.authenticate(session.token)).rejects.toMatchObject({
    code: "INVALID_SESSION",
  });
  await expect(
    new ConversationsService(tenant).createConversation(
      actor,
      {
        first_message: {
          body: "Blocked",
          client_message_id: randomUUID(),
          attachment_ids: [],
        },
      },
      randomUUID(),
    ),
  ).rejects.toMatchObject({ code: "VISITOR_BLOCKED" });
});
