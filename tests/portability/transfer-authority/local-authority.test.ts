import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { withPublishedTransfer } from "../helpers/project-transfer-fixture.js";
import { withTenant } from "../../../packages/db/src/tenant-transaction.js";
import { LocalProjectMigrationAuthority } from "../../../packages/adapters/src/portability/transfer/local-authority.js";
function intent(f: any, w = f.actor.workspaceId) {
  return {
    version: 1 as const,
    id: randomUUID(),
    origin_id: f.enrollment.originId,
    workspace_id: w,
    requested_at: new Date().toISOString(),
    subject: { kind: "visitor" as const, visitor_id: randomUUID() },
    command_key_id: randomUUID(),
    deleted_command_hashes: [],
  };
}
async function all(binding: any) {
  const records = [];
  for await (const r of binding.records()) records.push(r);
  return records;
}
test("local authority binds actual archive and filters journal while other workspace keeps writing", async () => {
  await withPublishedTransfer(async (f) => {
    const own = intent(f);
    await f.journal.appendAndSync(own);
    const authority = new LocalProjectMigrationAuthority(
      f.db.jobs,
      f.journal,
      f.gateLedger,
      f.enrollment,
    );
    const request = {
      targetWorkspaceId: f.targetWorkspaceId,
      archiveHash: f.hash,
      archiveObjectId: f.objectId,
    };
    const binding = await authority.acquire(request);
    expect(binding.proof).toMatchObject({
      sourceArtifactId: f.artifactId,
      archiveObjectId: f.objectId,
      archiveHash: f.hash,
      targetWorkspaceId: f.targetWorkspaceId,
      sourceGateId: f.gateId,
    });
    expect((await all(binding)).map((r) => r.intent.id)).toEqual([own.id]);
    const other = (await f.db.member()).actor;
    await withTenant(f.db.pool, other.workspaceId, (tx) =>
      tx.query(
        "INSERT INTO sites(workspace_id,name)VALUES($1,'other remains live')",
        [other.workspaceId],
      ),
    );
    await f.journal.appendAndSync(intent(f, other.workspaceId));
    await binding.assertCurrent();
    expect((await all(binding)).map((r) => r.intent.id)).toEqual([own.id]);
    await f.journal.appendAndSync(intent(f));
    await expect(binding.assertCurrent()).rejects.toThrow();
    await binding.close();
    await expect(binding.assertCurrent()).rejects.toThrow();
    const resumed = await authority.acquire(request);
    expect(await all(resumed)).toHaveLength(2);
    await resumed.close();
    for (const invalid of [
      { ...request, targetWorkspaceId: randomUUID() },
      { ...request, archiveObjectId: randomUUID() },
      { ...request, archiveHash: "0".repeat(64) },
    ])
      await expect(authority.acquire(invalid)).rejects.toThrow();
    await expect(
      new LocalProjectMigrationAuthority(f.db.jobs, f.journal, f.gateLedger, {
        ...f.enrollment,
        ledgerId: randomUUID(),
      }).acquire(request),
    ).rejects.toThrow();
  });
}, 120000);
test("local source proof survives verified export spool cleanup but refuses workspace erase history", async () => {
  await withPublishedTransfer(async (f) => {
    const authority = new LocalProjectMigrationAuthority(
      f.db.jobs,
      f.journal,
      f.gateLedger,
      f.enrollment,
    );
    const request = {
      targetWorkspaceId: f.targetWorkspaceId,
      archiveHash: f.hash,
      archiveObjectId: f.objectId,
    };
    await f.transfer.cancel(f.actor, f.artifactId);
    for (let i = 0; i < 8; i++) await f.transfer.tick();
    expect(
      (
        await f.db.root.query("SELECT id FROM portability_jobs WHERE id=$1", [
          f.artifactId,
        ])
      ).rows,
    ).toHaveLength(0);
    const bound = await authority.acquire(request);
    await bound.assertCurrent();
    await bound.close();
    await f.journal.appendAndSync({
      ...intent(f),
      subject: { kind: "workspace" },
    });
    await expect(authority.acquire(request)).rejects.toThrow();
  });
}, 120000);
