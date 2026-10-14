import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, expect, test } from "vitest";
import { attachmentDatabase } from "../portability/helpers/database.js";
import { createAuth } from "../../apps/api/src/plugins/auth.js";
import { OnboardingService } from "../../packages/domain/src/sites/onboarding.js";

const db = attachmentDatabase();
beforeAll(() => db.start(), 120_000);
afterAll(() => db.stop(), 60_000);
async function user() {
  return (
    await createAuth(db.auth, db.config).api.signUpEmail({
      body: {
        email: `cloud-${randomUUID()}@example.test`,
        name: "Cloud",
        password: "Strong-fixture-password!42",
      },
    })
  ).user;
}
test("global email verification precedes every SaaS provisioning path without changing privacy lifecycle", async () => {
  const account = await user();
  const service = new OnboardingService(db.pool, db.auth, "saas");
  await expect(
    service.provision(account.id, "Pending cloud"),
  ).rejects.toMatchObject({ status: 403, code: "EMAIL_UNVERIFIED" });
  await expect(
    db.auth.query("SELECT create_workspace($1,$2,'saas')", [
      account.id,
      "Bypass attempt",
    ]),
  ).rejects.toMatchObject({ code: "42501" });
  expect(
    (await db.root.query("SELECT count(*)::int AS n FROM workspaces")).rows[0]
      .n,
  ).toBe(0);
  await db.root.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [
    account.id,
  ]);
  const provisioned = await service.provision(account.id, "Verified cloud");
  const row = (
    await db.root.query(
      "SELECT w.mode,w.lifecycle,g.state AS gate_state FROM workspaces w JOIN saas_origin_gates g ON g.workspace_id=w.id WHERE w.id=$1",
      [provisioned.workspaceId],
    )
  ).rows[0];
  expect(row).toEqual({
    mode: "saas",
    lifecycle: "active",
    gate_state: "pending",
  });
  expect(
    (
      await db.auth.query(
        "SELECT role,state FROM auth_workspace_memberships WHERE workspace_id=$1 AND user_id=$2",
        [provisioned.workspaceId, account.id],
      )
    ).rows[0],
  ).toEqual({ role: "owner", state: "active" });
});
test("self-hosted provisioning preserves the existing operator workflow and does not create a cloud gate", async () => {
  const account = await user();
  const provisioned = await new OnboardingService(
    db.pool,
    db.auth,
    "selfhosted",
  ).provision(account.id, "Local workspace");
  const row = (
    await db.root.query("SELECT mode,lifecycle FROM workspaces WHERE id=$1", [
      provisioned.workspaceId,
    ])
  ).rows[0];
  expect(row).toEqual({ mode: "selfhosted", lifecycle: "active" });
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int AS n FROM saas_origin_gates WHERE workspace_id=$1",
        [provisioned.workspaceId],
      )
    ).rows[0].n,
  ).toBe(0);
});
