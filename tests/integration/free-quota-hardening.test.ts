import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { SelfhostProtocolQuota } from "../../packages/adapters/src/portability/selfhost-protocol-quota.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { attachmentDatabase } from "../portability/helpers/database.js";
const db = attachmentDatabase();
const quota = new SelfhostProtocolQuota();
const service = new WorkspacesService(db.pool);
beforeAll(() => db.start(), 120_000);
afterAll(() => db.stop(), 60_000);
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
async function owner() {
  const { actor } = await db.member();
  await db.root.query("UPDATE workspaces SET mode='saas' WHERE id=$1", [
    actor.workspaceId,
  ]);
  return actor;
}
async function upload(actor: Awaited<ReturnType<typeof owner>>) {
  const jobId = randomUUID();
  await withTenant(db.pool, actor.workspaceId, async (tx) => {
    await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
      actor.workspaceId,
    ]);
    await tx.query("SELECT public.portability_prepare_upload($1,$2,$3,$4,$5)", [
      jobId,
      actor.membershipId,
      actor.userId,
      hash(jobId),
      hash(actor.userId),
    ]);
  });
  return jobId;
}
const dimensions = (bytes: string) => ({
  kind: "upload" as const,
  sites: 0,
  invitations: 0,
  temporaryBytes: bytes,
  materializedBytes: "0",
});
test("exact SaaS reservations share one workspace GiB and preserve null-hash replay", async () => {
  const a = await owner(),
    one = await upload(a),
    two = await upload(a),
    three = await upload(a);
  const reserve = (jobId: string, bytes: string) =>
    withTenant(db.pool, a.workspaceId, (tx) =>
      quota.reserve(tx, { ...dimensions(bytes), jobId, archiveHash: null }),
    );
  const first = await reserve(one, "1073741823");
  await expect(reserve(two, "2")).rejects.toMatchObject({
    status: 429,
    code: "PORTABILITY_CAPACITY",
  });
  await expect(reserve(two, "1")).resolves.toMatchObject({
    id: expect.any(String),
  });
  await withTenant(db.pool, a.workspaceId, (tx) =>
    quota.bindArchive(tx, {
      jobId: one,
      reservationId: first.id,
      archiveHash: hash("archive"),
    }),
  );
  await expect(reserve(one, "1073741823")).resolves.toEqual(first);
  await expect(reserve(three, "1")).rejects.toMatchObject({
    status: 429,
    code: "PORTABILITY_CAPACITY",
  });
}, 120_000);

test("acceptance requires an active issuer and fresh Owner reissue repairs the issuer", async () => {
  const a = await owner();
  const { actor: admin } = await db.member("admin", a.workspaceId);
  await db.root.query("UPDATE workspaces SET mode='selfhosted' WHERE id=$1", [
    a.workspaceId,
  ]);
  const { actor: invitee } = await db.member();
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [
      invitee.userId,
    ])
  ).rows[0].email;
  const invitation = await service.invite(admin, { email, role: "agent" });
  await db.root.query("UPDATE memberships SET state='suspended' WHERE id=$1", [
    admin.membershipId,
  ]);
  await expect(
    service.acceptInvite(invitee.userId, email, invitation.token),
  ).rejects.toMatchObject({ status: 409, code: "INVITATION_INVALID" });
  expect(
    (
      await db.root.query("SELECT accepted_at FROM invitations WHERE id=$1", [
        invitation.id,
      ])
    ).rows[0].accepted_at,
  ).toBeNull();
  const reissued = await service.reissueInvite(a, invitation.id);
  expect(
    (
      await db.root.query("SELECT invited_by FROM invitations WHERE id=$1", [
        invitation.id,
      ])
    ).rows[0].invited_by,
  ).toBe(a.membershipId);
  await expect(
    service.acceptInvite(invitee.userId, email, reissued.token),
  ).resolves.toEqual({ workspace_id: a.workspaceId });
}, 120_000);

test("inactive historical Owner gains only the invited role on acceptance", async () => {
  const a = await owner();
  const { actor: former } = await db.member("owner", a.workspaceId);
  await db.root.query("UPDATE memberships SET state='suspended' WHERE id=$1", [
    former.membershipId,
  ]);
  await db.root.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [
    former.userId,
  ]);
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [former.userId])
  ).rows[0].email;
  const invitation = await service.invite(a, { email, role: "agent" });
  await service.acceptInvite(former.userId, email, invitation.token);
  expect(
    (
      await db.root.query("SELECT role,state FROM memberships WHERE id=$1", [
        former.membershipId,
      ])
    ).rows[0],
  ).toMatchObject({ role: "agent", state: "active" });
}, 120_000);

test("database expiry remains authoritative if application clock lags", async () => {
  const a = await owner();
  const { actor: invitee } = await db.member();
  await db.root.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [
    invitee.userId,
  ]);
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [
      invitee.userId,
    ])
  ).rows[0].email;
  const invitation = await service.invite(a, { email, role: "agent" });
  await db.root.query(
    "UPDATE invitations SET expires_at=now()-interval '1 second' WHERE id=$1",
    [invitation.id],
  );
  const original = Date.now;
  Date.now = () => original() - 60_000;
  try {
    await expect(
      service.acceptInvite(invitee.userId, email, invitation.token),
    ).rejects.toMatchObject({ status: 409, code: "INVITATION_INVALID" });
  } finally {
    Date.now = original;
  }
}, 120_000);
