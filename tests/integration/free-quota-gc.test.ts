import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { KnowledgeService } from "../../packages/domain/src/knowledge/service.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { attachmentDatabase } from "../portability/helpers/database.js";

const db = attachmentDatabase();
const kb = new KnowledgeService(db.pool);
beforeAll(() => db.start(), 120_000);
afterAll(() => db.stop(), 60_000);

async function fixture() {
  const { actor } = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(actor, {
    name: "Knowledge cleanup",
    origin: "https://knowledge-cleanup.example",
  });
  await db.root.query("UPDATE workspaces SET mode='saas' WHERE id=$1", [
    actor.workspaceId,
  ]);
  return { actor, site };
}

test("archiving retains quota; explicit archived cleanup removes actual rows and admits the next source", async () => {
  const { actor, site } = await fixture();
  let last: Awaited<ReturnType<typeof kb.stage>> | undefined;
  for (let index = 0; index < 50; index++) {
    last = await kb.stage(actor, site.id, {
      title: `Source ${index}`,
      body: "Answer",
    });
  }
  await kb.remove(actor, site.id, last!.source.id, last!.source.version);
  const add = () =>
    kb.stage(actor, site.id, { title: "Extra", body: "Extra answer" });
  await expect(add()).rejects.toMatchObject({
    status: 429,
    code: "QUOTA_EXCEEDED",
  });
  expect(kb).toHaveProperty("listArchived", expect.any(Function));
  expect(kb).toHaveProperty("purgeArchived", expect.any(Function));
  const archived = await kb.listArchived(actor, site.id);
  expect(archived).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: last!.source.id })]),
  );
  await expect(
    kb.purgeArchived(actor, site.id, last!.source.id, last!.source.version + 1),
  ).resolves.toMatchObject({ deleted: true });
  const rows = await withTenant(db.pool, actor.workspaceId, async (tx) => {
    return Promise.all([
      tx.query("SELECT count(*)::int AS n FROM knowledge_sources WHERE id=$1", [
        last!.source.id,
      ]),
      tx.query(
        "SELECT count(*)::int AS n FROM knowledge_source_versions WHERE source_id=$1",
        [last!.source.id],
      ),
      tx.query(
        "SELECT count(*)::int AS n FROM knowledge_chunks WHERE source_id=$1",
        [last!.source.id],
      ),
    ]);
  });
  expect(rows.map((row) => row.rows[0].n)).toEqual([0, 0, 0]);
  await expect(add()).resolves.toHaveProperty("source.id");
}, 120_000);

test("cleanup refuses active sources, stale versions, revoked Admin and foreign workspace identifiers", async () => {
  const { actor, site } = await fixture();
  const { actor: admin } = await db.member("admin", actor.workspaceId);
  const source = await kb.save(admin, site.id, {
    title: "Published",
    body: "Required answer",
    published: true,
  });
  expect(kb).toHaveProperty("purgeArchived", expect.any(Function));
  await expect(
    kb.purgeArchived(admin, site.id, source.id, source.version),
  ).rejects.toMatchObject({ status: 409, code: "KNOWLEDGE_NOT_ARCHIVED" });
  await kb.remove(admin, site.id, source.id, source.version);
  await expect(
    kb.purgeArchived(admin, site.id, source.id, source.version),
  ).rejects.toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
  const foreign = await fixture();
  await expect(
    kb.purgeArchived(
      foreign.actor,
      foreign.site.id,
      source.id,
      source.version + 1,
    ),
  ).rejects.toMatchObject({ status: 404 });
  await db.root.query("UPDATE memberships SET role='agent' WHERE id=$1", [
    admin.membershipId,
  ]);
  await expect(
    kb.purgeArchived(admin, site.id, source.id, source.version + 1),
  ).rejects.toMatchObject({ status: 403 });
  expect(
    (
      await db.root.query("SELECT state FROM knowledge_sources WHERE id=$1", [
        source.id,
      ])
    ).rows[0].state,
  ).toBe("archived");
}, 120_000);

test("archived cleanup preserves referenced import provenance and its source, versions and chunks", async () => {
  const { actor, site } = await fixture();
  const staged = await kb.stage(actor, site.id, {
    title: "Imported evidence",
    body: "Recorded source",
  });
  await withTenant(db.pool, actor.workspaceId, (tx) =>
    tx.query(
      "INSERT INTO knowledge_import_jobs(workspace_id,site_id,requested_by,request_key,input_hash,url,title,source_id,candidate_version_id,state,finished_at) VALUES($1,$2,$3,$4,$5,'https://knowledge.example/evidence','Evidence',$6,$7,'ready',now())",
      [
        actor.workspaceId,
        site.id,
        actor.membershipId,
        randomUUID(),
        "a".repeat(64),
        staged.source.id,
        staged.version.id,
      ],
    ),
  );
  await kb.remove(actor, site.id, staged.source.id, staged.source.version);
  expect(kb).toHaveProperty("purgeArchived", expect.any(Function));
  await expect(
    kb.purgeArchived(
      actor,
      site.id,
      staged.source.id,
      staged.source.version + 1,
    ),
  ).rejects.toMatchObject({ status: 409, code: "KNOWLEDGE_REFERENCED" });
  const row = (
    await db.root.query(
      "SELECT (SELECT count(*) FROM knowledge_sources WHERE id=$1)::int AS sources,(SELECT count(*) FROM knowledge_source_versions WHERE source_id=$1)::int AS versions,(SELECT count(*) FROM knowledge_chunks WHERE source_id=$1)::int AS chunks,(SELECT count(*) FROM knowledge_import_jobs WHERE source_id=$1)::int AS jobs",
      [staged.source.id],
    )
  ).rows[0];
  expect(row).toEqual({ sources: 1, versions: 1, chunks: 1, jobs: 1 });
}, 120_000);

test("archived cleanup preserves the citations of a completed AI answer", async () => {
  const { actor, site } = await fixture();
  const staged = await kb.stage(actor, site.id, {
    title: "Cited evidence",
    body: "Recorded answer",
  });
  await withTenant(db.pool, actor.workspaceId, async (tx) => {
    const run = (
      await tx.query(
        "INSERT INTO ai_runs(workspace_id,site_id,request_key,requested_by,provider,trigger_seq,handling_version,knowledge_version,execution_kind,activation_question,state,handoff,finished_at) VALUES($1,$2,$3,$4,'codex',0,1,1,'activation','Evidence question','succeeded',false,now()) RETURNING id",
        [actor.workspaceId, site.id, randomUUID(), actor.membershipId],
      )
    ).rows[0];
    const chunk = (
      await tx.query(
        "SELECT id FROM knowledge_chunks WHERE source_id=$1 LIMIT 1",
        [staged.source.id],
      )
    ).rows[0];
    await tx.query(
      "INSERT INTO ai_run_sources(workspace_id,site_id,run_id,chunk_id,source_id,source_version_id,source_version,title,ordinal) VALUES($1,$2,$3,$4,$5,$6,$7,$8,0)",
      [
        actor.workspaceId,
        site.id,
        run.id,
        chunk.id,
        staged.source.id,
        staged.version.id,
        staged.version.version,
        "Cited evidence",
      ],
    );
  });
  await kb.remove(actor, site.id, staged.source.id, staged.source.version);
  await expect(
    kb.purgeArchived(
      actor,
      site.id,
      staged.source.id,
      staged.source.version + 1,
    ),
  ).rejects.toMatchObject({ status: 409, code: "KNOWLEDGE_REFERENCED" });
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int AS n FROM ai_run_sources WHERE source_id=$1",
        [staged.source.id],
      )
    ).rows[0].n,
  ).toBe(1);
});

test("8000 physical retained chunks across versions fit; the next stage rolls back without changing either version", async () => {
  const { actor, site } = await fixture();
  const initial = await kb.stage(actor, site.id, {
    title: "Chunk boundary",
    body: "x",
  });
  const id = randomUUID();
  const body = "x".repeat(7999);
  await withTenant(db.pool, actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO knowledge_source_versions(id,workspace_id,site_id,source_id,version,title,body,locale,content_hash,state) VALUES($1,$2,$3,$4,2,'Boundary',$5,'simple',$6,'indexing')",
      [
        id,
        actor.workspaceId,
        site.id,
        initial.source.id,
        body,
        createHash("sha256").update(body).digest("hex"),
      ],
    );
  });
  for (let first = 0; first < 7999; first += 250) {
    await withTenant(db.pool, actor.workspaceId, (tx) =>
      tx.query(
        "INSERT INTO knowledge_chunks(workspace_id,site_id,source_id,source_version_id,source_version,ordinal,body,locale) SELECT $1,$2,$3,$4,2,n,'x','simple' FROM generate_series($5::integer,$6::integer) AS n",
        [
          actor.workspaceId,
          site.id,
          initial.source.id,
          id,
          first,
          Math.min(first + 249, 7998),
        ],
      ),
    );
  }
  await withTenant(db.pool, actor.workspaceId, async (tx) => {
    await tx.query(
      "UPDATE knowledge_source_versions SET state='ready' WHERE id=$1",
      [id],
    );
    await tx.query(
      "UPDATE knowledge_sources SET version=2,draft_version_id=$2 WHERE id=$1",
      [initial.source.id, id],
    );
  });
  await expect(
    kb.stage(
      actor,
      site.id,
      { title: "Over boundary", body: "y" },
      initial.source.id,
      2,
    ),
  ).rejects.toMatchObject({ status: 429, code: "QUOTA_EXCEEDED" });
  const row = (
    await db.root.query(
      "SELECT (SELECT count(*) FROM knowledge_chunks WHERE workspace_id=$1)::int AS chunks,(SELECT count(*) FROM knowledge_source_versions WHERE source_id=$2)::int AS versions,(SELECT version FROM knowledge_sources WHERE id=$2) AS version",
      [actor.workspaceId, initial.source.id],
    )
  ).rows[0];
  expect(row).toEqual({ chunks: 8000, versions: 2, version: 2 });
}, 120_000);
