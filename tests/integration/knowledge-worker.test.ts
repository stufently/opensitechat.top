import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";

const db = attachmentDatabase();
beforeAll(() => db.start());
afterAll(() => db.stop());
test("import metadata selection cannot be starved by another pool or tenant and grants no content access", async () => {
  const a = await db.member(),
    b = await db.member(),
    inactive = await db.member();
  await db.root.query(
    "UPDATE workspaces SET lifecycle='importing' WHERE id=$1",
    [inactive.actor.workspaceId],
  );
  for (const [workspace, count, kind, age] of [
    [a.actor.workspaceId, 105, "knowledge.import", 100],
    [b.actor.workspaceId, 1, "knowledge.import", 10],
    [inactive.actor.workspaceId, 1, "knowledge.import", 200],
    [a.actor.workspaceId, 110, "notification.delivery", 300],
  ] as const) {
    await db.root.query(
      "INSERT INTO scheduler_due(workspace_id,kind,ref_id,due_at,fence) SELECT $1,$2,gen_random_uuid(),now()-($3::int * interval '1 second'),0 FROM generate_series(1,$4::int)",
      [workspace, kind, age, count],
    );
  }
  const due = await db.jobs.query(
    "SELECT * FROM due_knowledge_imports(2,'{}'::uuid[])",
  );
  expect(due.rows.map((x) => x.workspace_id)).toEqual([
    a.actor.workspaceId,
    b.actor.workspaceId,
  ]);
  expect(
    due.rows.every(
      (x) => Object.keys(x).sort().join(",") === "ref_id,workspace_id",
    ),
  ).toBe(true);
  const next = await db.jobs.query(
    "SELECT * FROM due_knowledge_imports(2,$1::uuid[])",
    [[a.actor.workspaceId]],
  );
  expect(next.rows.map((x) => x.workspace_id)).toEqual([b.actor.workspaceId]);
  await db.root.query(
    "UPDATE scheduler_due SET lease_until=now()+interval '30 seconds' WHERE ref_id=$1",
    [next.rows[0].ref_id],
  );
  expect(
    (
      await db.jobs.query(
        "SELECT * FROM due_knowledge_imports(100,$1::uuid[])",
        [[a.actor.workspaceId]],
      )
    ).rows,
  ).toEqual([]);
  await expect(
    db.jobs.query("SELECT url FROM knowledge_import_jobs WHERE id=$1", [
      randomUUID(),
    ]),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    db.pool.query("SELECT * FROM due_knowledge_imports(2,'{}'::uuid[])"),
  ).rejects.toMatchObject({ code: "42501" });
});
