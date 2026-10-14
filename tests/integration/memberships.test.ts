import { beforeAll, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { migrate } from "../../packages/db/src/migrate.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
const c = testConfig(),
  pool = new Pool({ connectionString: c.tenantUrl });
let service: WorkspacesService;
beforeAll(async () => {
  await migrate(c.migrationUrl, [
    c.tenantUrl,
    c.authUrl,
    c.jobUrl,
    c.realtimeUrl,
  ]);
  service = new WorkspacesService(pool);
});
afterAll(() => pool.end());
test("agent cannot change membership and the last Owner cannot be demoted or removed", async () => {
  const owner = await memberFixture(),
    agent = await memberFixture("agent", owner.actor.workspaceId);
  await expect(
    service.changeMembership(agent.actor, owner.actor.membershipId, {
      role: "agent",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    service.changeMembership(owner.actor, owner.actor.membershipId, {
      role: "agent",
    }),
  ).rejects.toMatchObject({ code: "LAST_OWNER" });
  await expect(
    service.removeMembership(owner.actor, owner.actor.membershipId),
  ).rejects.toMatchObject({ code: "LAST_OWNER" });
});
test("invitation expires and cannot be accepted twice or by a different email", async () => {
  const owner = await memberFixture(),
    target = await memberFixture();
  const invite = await service.invite(owner.actor, {
    email: target.email,
    role: "agent",
  });
  await expect(
    service.acceptInvite(owner.actor.userId, owner.email, invite.token),
  ).rejects.toMatchObject({ code: "INVITATION_INVALID" });
  await service.acceptInvite(target.actor.userId, target.email, invite.token);
  await expect(
    service.acceptInvite(target.actor.userId, target.email, invite.token),
  ).rejects.toMatchObject({ code: "INVITATION_INVALID" });
  await expect(
    service.invite(owner.actor, { email: target.email, role: "agent" }),
  ).rejects.toMatchObject({ code: "INVITATION_EXISTS" });
  const expiringTarget = await memberFixture();
  const expired = await service.invite(owner.actor, {
    email: expiringTarget.email,
    role: "agent",
  });
  const root = new Pool({ connectionString: c.migrationUrl });
  await root.query(
    "UPDATE invitations SET expires_at=now()-interval'1 second' WHERE id=$1",
    [expired.id],
  );
  await root.end();
  await expect(
    service.acceptInvite(
      expiringTarget.actor.userId,
      expiringTarget.email,
      expired.token,
    ),
  ).rejects.toMatchObject({ code: "INVITATION_INVALID" });
});
