import { createHash, randomUUID } from "node:crypto";
import { beforeAll, afterAll, expect, test } from "vitest";
import { attachmentDatabase } from "./helpers/database.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { configurePortabilityTemporaryBudget } from "../../packages/adapters/src/portability/temporary-budget.js";
import { createPortabilityQuota } from "../../packages/adapters/src/portability/workspace-quota.js";

const db = attachmentDatabase();
beforeAll(() => db.start(), 120_000);
afterAll(() => db.stop(), 60_000);
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
test("trusted job configuration applies a global budget without releasing existing holds", async () => {
  await configurePortabilityTemporaryBudget(
    { ...db.config, portabilityTemporaryBudgetBytes: "131072" },
    db.jobs,
  );
  const quota = createPortabilityQuota();
  const { actor } = await db.member();
  async function reserve(bytes: string) {
    const id = randomUUID();
    return withTenant(db.pool, actor.workspaceId, async (tx) => {
      await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        actor.workspaceId,
      ]);
      await tx.query("SELECT portability_prepare_upload($1,$2,$3,$4,$5)", [
        id,
        actor.membershipId,
        actor.userId,
        hash(id),
        hash(actor.userId),
      ]);
      return quota.reserve(tx, {
        jobId: id,
        archiveHash: null,
        kind: "upload",
        sites: 0,
        invitations: 0,
        temporaryBytes: bytes,
        materializedBytes: "0",
      });
    });
  }
  await reserve("131072");
  await expect(reserve("1")).rejects.toMatchObject({
    status: 429,
    code: "PORTABILITY_CAPACITY",
  });
  await configurePortabilityTemporaryBudget(
    { ...db.config, portabilityTemporaryBudgetBytes: "1" },
    db.jobs,
  );
  const held = (
    await db.root.query(
      "SELECT sum(temporary_byte_cap)::text AS bytes FROM portability_jobs WHERE workspace_id=$1",
      [actor.workspaceId],
    )
  ).rows[0];
  expect(held.bytes).toBe("131072");
  await expect(reserve("1")).rejects.toMatchObject({
    code: "PORTABILITY_CAPACITY",
  });
  await expect(
    configurePortabilityTemporaryBudget(
      { ...db.config, portabilityTemporaryBudgetBytes: "01" },
      db.jobs,
    ),
  ).rejects.toThrow("INVALID_PORTABILITY_CONFIGURATION");
  expect(
    (
      await db.root.query(
        "SELECT byte_limit::text AS bytes FROM portability_temp_budget",
      )
    ).rows[0].bytes,
  ).toBe("1");
});
test("tenant callers cannot change the trusted budget", async () => {
  const { actor } = await db.member();
  await expect(
    withTenant(db.pool, actor.workspaceId, (tx) =>
      tx.query("SELECT portability_configure_temp_budget(9223372036854775807)"),
    ),
  ).rejects.toMatchObject({ code: "42501" });
});
