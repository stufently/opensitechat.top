import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { attachmentDatabase } from "../portability/helpers/database.js";
import { SelfhostProtocolQuota } from "../../packages/adapters/src/portability/selfhost-protocol-quota.js";

const db = attachmentDatabase();
beforeAll(() => db.start(), 120_000);
afterAll(() => db.stop(), 60_000);

async function workspace() {
  const { actor } = await db.member();
  await db.root.query("UPDATE workspaces SET mode='saas' WHERE id=$1", [
    actor.workspaceId,
  ]);
  const site = randomUUID(),
    visitor = randomUUID();
  await withTenant(db.pool, actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO sites(id,workspace_id,name) VALUES($1,$2,'Quota')",
      [site, actor.workspaceId],
    );
    await tx.query(
      "INSERT INTO visitors(id,workspace_id,site_id) VALUES($1,$2,$3)",
      [visitor, actor.workspaceId, site],
    );
  });
  return { ...actor, site, visitor };
}

test("499 dialogs admit exactly one of two concurrent new dialogs, and deletion does not refund", async () => {
  const w = await workspace();
  await withTenant(db.pool, w.workspaceId, (tx) =>
    tx.query(
      "INSERT INTO conversations(workspace_id,site_id,visitor_id,status) SELECT $1,$2,$3,'resolved' FROM generate_series(1,499)",
      [w.workspaceId, w.site, w.visitor],
    ),
  );
  const create = () =>
    withTenant(db.pool, w.workspaceId, (tx) =>
      tx.query(
        "INSERT INTO conversations(workspace_id,site_id,visitor_id,status) VALUES($1,$2,$3,'resolved') RETURNING id",
        [w.workspaceId, w.site, w.visitor],
      ),
    );
  const result = await Promise.allSettled([create(), create()]);
  expect(result.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  const denied = result.find((x) => x.status === "rejected");
  expect(denied).toMatchObject({
    status: "rejected",
    reason: { status: 429, code: "QUOTA_EXCEEDED" },
  });
  await db.root.query("DELETE FROM conversations WHERE workspace_id=$1", [
    w.workspaceId,
  ]);
  await expect(create()).rejects.toMatchObject({
    status: 429,
    code: "QUOTA_EXCEEDED",
  });
}, 120_000);

test("retained archived sources consume capacity until physical deletion", async () => {
  const w = await workspace();
  await withTenant(db.pool, w.workspaceId, (tx) =>
    tx.query(
      "INSERT INTO knowledge_sources(workspace_id,site_id,title,body,kind,locale) SELECT $1,$2,'Source','Answer','faq','en' FROM generate_series(1,50)",
      [w.workspaceId, w.site],
    ),
  );
  const add = () =>
    withTenant(db.pool, w.workspaceId, (tx) =>
      tx.query(
        "INSERT INTO knowledge_sources(workspace_id,site_id,title,body,kind,locale) VALUES($1,$2,'Extra','Answer','faq','en')",
        [w.workspaceId, w.site],
      ),
    );
  await expect(add()).rejects.toMatchObject({
    status: 429,
    code: "QUOTA_EXCEEDED",
  });
  await withTenant(db.pool, w.workspaceId, (tx) =>
    tx.query(
      "UPDATE knowledge_sources SET state='archived' WHERE workspace_id=$1",
      [w.workspaceId],
    ),
  );
  await expect(add()).rejects.toMatchObject({
    status: 429,
    code: "QUOTA_EXCEEDED",
  });
  await db.root.query(
    "DELETE FROM knowledge_sources WHERE id=(SELECT id FROM knowledge_sources WHERE workspace_id=$1 LIMIT 1)",
    [w.workspaceId],
  );
  await expect(add()).resolves.toMatchObject({ rowCount: 1 });
}, 120_000);

test("500 MiB includes file reservations and decreasing the account total frees capacity", async () => {
  const w = await workspace();
  await withTenant(db.pool, w.workspaceId, (tx) =>
    tx.query(
      "INSERT INTO storage_accounts(workspace_id,used_bytes,reserved_bytes) VALUES($1,524287999,1)",
      [w.workspaceId],
    ),
  );
  const reserve = () =>
    withTenant(db.pool, w.workspaceId, (tx) =>
      tx.query(
        "UPDATE storage_accounts SET reserved_bytes=reserved_bytes+1 WHERE workspace_id=$1",
        [w.workspaceId],
      ),
    );
  await expect(reserve()).rejects.toMatchObject({
    status: 429,
    code: "QUOTA_EXCEEDED",
  });
  await db.root.query(
    "UPDATE storage_accounts SET used_bytes=used_bytes-1 WHERE workspace_id=$1",
    [w.workspaceId],
  );
  await expect(reserve()).resolves.toMatchObject({ rowCount: 1 });
}, 120_000);

test("import preview counts additions and leaves historical dialog buckets outside the current cap", async () => {
  const { actor } = await db.member();
  await db.root.query("UPDATE workspaces SET mode='saas' WHERE id=$1", [
    actor.workspaceId,
  ]);
  const quota = new SelfhostProtocolQuota();
  const base = {
    kind: "import" as const,
    sites: 1,
    invitations: 1,
    temporaryBytes: "0",
    materializedBytes: "524288000",
    knowledgeSources: 50,
    knowledgeChunks: 8000,
    dialogsByUtcMonth: [{ month: "0000-01", count: 999 }],
  };
  const preview = (add: Partial<typeof base>) =>
    withTenant(db.pool, actor.workspaceId, (tx) =>
      quota.preview(tx, { ...base, ...add }),
    );
  await expect(preview({})).resolves.toEqual({ allowed: true, violations: [] });
  await expect(preview({ sites: 2 })).resolves.toMatchObject({
    allowed: false,
    violations: expect.arrayContaining(["sites"]),
  });
  await expect(preview({ invitations: 2 })).resolves.toMatchObject({
    allowed: false,
    violations: expect.arrayContaining(["staff"]),
  });
  await expect(
    preview({ materializedBytes: "524288001" }),
  ).resolves.toMatchObject({
    allowed: false,
    violations: expect.arrayContaining(["storageBytes"]),
  });
}, 120_000);
