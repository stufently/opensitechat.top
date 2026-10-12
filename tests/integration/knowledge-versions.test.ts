import { beforeAll, afterAll, expect, test } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { KnowledgeService } from "../../packages/domain/src/knowledge/service.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
const db = attachmentDatabase();
beforeAll(() => db.start());
afterAll(() => db.stop());
const kb = new KnowledgeService(db.pool);
async function fixture() {
  const { actor } = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(actor, {
    name: "Knowledge",
    origin: "https://knowledge.example",
  });
  return { actor, site };
}
async function epoch(workspace: string, site: string) {
  return withTenant(
    db.pool,
    workspace,
    async (tx) =>
      (
        await tx.query(
          "SELECT knowledge_version FROM site_ai_settings WHERE site_id=$1",
          [site],
        )
      ).rows[0].knowledge_version,
  );
}
test("staging keeps the published version, publication swaps atomically and stale writes have no effect", async () => {
  const { actor, site } = await fixture();
  const initial = await kb.save(actor, site.id, {
    title: "Support",
    body: "Support hours Monday morning",
    published: true,
  });
  const before = await epoch(actor.workspaceId, site.id);
  const draft = await kb.stage(
    actor,
    site.id,
    { title: "Support", body: "Support hours Tuesday evening", locale: "en" },
    initial.id,
    initial.version,
  );
  expect(await epoch(actor.workspaceId, site.id)).toBe(before);
  const retrieve = () =>
    withTenant(db.pool, actor.workspaceId, (tx) =>
      kb.retrieve(tx, site.id, "support hours", "en"),
    );
  expect((await retrieve())[0]!.text).toContain("Monday");
  expect((await kb.get(actor, site.id, initial.id)).body).toContain("Monday");
  await expect(
    kb.publish(actor, site.id, initial.id, draft.version.id, initial.version),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  const published = await kb.publish(
    actor,
    site.id,
    initial.id,
    draft.version.id,
    draft.source.version,
  );
  const chunks = await retrieve();
  expect(chunks[0]!.text).toContain("Tuesday");
  expect(chunks[0]!.source_version_id).toBe(draft.version.id);
  expect(chunks[0]!.source_version).toBe(draft.version.version);
  expect(await epoch(actor.workspaceId, site.id)).toBe(before + 1);
  await kb.unpublish(actor, site.id, initial.id, published.version);
  expect(await retrieve()).toEqual([]);
});
test("ready versions and chunks are immutable and composite references reject foreign site versions", async () => {
  const { actor, site } = await fixture();
  const first = await kb.stage(actor, site.id, {
    title: "First",
    body: "support first",
  });
  const secondSite = await new WorkspacesService(db.pool).createSite(actor, {
    name: "Second",
    origin: "https://second.example",
  });
  const second = await kb.stage(actor, secondSite.id, {
    title: "Second",
    body: "support second",
  });
  await expect(
    withTenant(db.pool, actor.workspaceId, (tx) =>
      tx.query(
        "UPDATE knowledge_source_versions SET body='forged' WHERE id=$1",
        [first.version.id],
      ),
    ),
  ).rejects.toThrow();
  await expect(
    withTenant(db.pool, actor.workspaceId, (tx) =>
      tx.query(
        "UPDATE knowledge_chunks SET body='forged' WHERE source_version_id=$1",
        [first.version.id],
      ),
    ),
  ).rejects.toThrow();
  await expect(
    withTenant(db.pool, actor.workspaceId, (tx) =>
      tx.query(
        "UPDATE knowledge_sources SET current_version_id=$2 WHERE id=$1",
        [first.source.id, second.version.id],
      ),
    ),
  ).rejects.toThrow();
  await expect(
    kb.publish(
      actor,
      site.id,
      first.source.id,
      second.version.id,
      first.source.version,
    ),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  const stranger = await db.member();
  await expect(
    kb.versions(stranger.actor, site.id, first.source.id),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(
    await withTenant(
      db.pool,
      stranger.actor.workspaceId,
      async (tx) =>
        (
          await tx.query(
            "SELECT id FROM knowledge_source_versions WHERE id=$1",
            [first.version.id],
          )
        ).rows,
    ),
  ).toEqual([]);
});
test("retrieval scopes before ranking, respects source language and caps UTF8 chunks and total context", async () => {
  const { actor, site } = await fixture();
  for (let index = 0; index < 8; index++)
    await kb.save(actor, site.id, {
      title: `Support ${index}`,
      body: `support ${"support information ".repeat(900)}`,
      published: true,
    });
  await kb.save(actor, site.id, {
    title: "Draft",
    body: "support draft must stay private",
    published: false,
  });
  const ru = await kb.stage(actor, site.id, {
    title: "Возврат",
    body: "Возврат товара в течение тридцати дней",
    locale: "ru",
  });
  await kb.publish(
    actor,
    site.id,
    ru.source.id,
    ru.version.id,
    ru.source.version,
  );
  const results = await withTenant(db.pool, actor.workspaceId, (tx) =>
    kb.retrieve(tx, site.id, "support", "en"),
  );
  expect(results.length).toBeGreaterThan(0);
  expect(results.length).toBeLessThanOrEqual(6);
  expect(
    results.reduce((n, c) => n + Buffer.byteLength(c.text), 0),
  ).toBeLessThanOrEqual(19200);
  expect(results.every((c) => Buffer.byteLength(c.text) <= 5000)).toBe(true);
  expect(JSON.stringify(results)).not.toContain("private");
  expect(
    await withTenant(db.pool, actor.workspaceId, (tx) =>
      kb.retrieve(tx, site.id, "support", "en"),
    ),
  ).toEqual(results);
  expect(
    (
      await withTenant(db.pool, actor.workspaceId, (tx) =>
        kb.retrieve(tx, site.id, "возврат", "ru"),
      )
    )[0]!.source_id,
  ).toBe(ru.source.id);
  await kb.remove(
    actor,
    site.id,
    ru.source.id,
    (await kb.get(actor, site.id, ru.source.id)).version,
  );
  expect(
    await withTenant(db.pool, actor.workspaceId, (tx) =>
      kb.retrieve(tx, site.id, "возврат", "ru"),
    ),
  ).toEqual([]);
  await expect(
    kb.stage(actor, site.id, { title: "Overlong", body: "я".repeat(60000) }),
  ).rejects.toMatchObject({ code: "INVALID_SOURCE" });
});

import { randomUUID } from "node:crypto";
import { ImportsService } from "../../packages/domain/src/knowledge/imports.js";
async function importFixture() {
  const f = await fixture();
  await db.root.query(
    "UPDATE site_origins SET verified_at=now() WHERE site_id=$1",
    [f.site.id],
  );
  return f;
}
test("durable imports deduplicate bound input and create only a manually publishable candidate", async () => {
  const { actor, site } = await importFixture();
  const imports = new ImportsService(db.pool, {
    async fetch(url) {
      return { url, text: "Support imported candidate" };
    },
  });
  const input = {
    url: "https://knowledge.example/page?utm_source=tracking#fragment",
    title: "Imported",
    request_key: randomUUID(),
  };
  const job = await imports.request(actor, site.id, input);
  expect((await imports.request(actor, site.id, input)).id).toBe(job.id);
  await expect(
    imports.request(actor, site.id, { ...input, title: "Different" }),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  expect(
    (await db.jobs.query("SELECT * FROM due_jobs(500)")).rows.find(
      (row) => row.ref_id === job.id,
    ),
  ).toMatchObject({ kind: "knowledge.import" });
  await expect(
    db.jobs.query("SELECT * FROM knowledge_import_jobs"),
  ).rejects.toThrow();
  await imports.execute(actor.workspaceId, job.id);
  const ready = await imports.get(actor, site.id, job.id);
  expect(ready.state).toBe("ready");
  expect(ready.url).toBe("https://knowledge.example/page");
  expect(
    await withTenant(db.pool, actor.workspaceId, (tx) =>
      kb.retrieve(tx, site.id, "support", "en"),
    ),
  ).toEqual([]);
  const source = await kb.get(actor, site.id, ready.source_id!);
  await kb.publish(
    actor,
    site.id,
    source.id,
    ready.candidate_version_id!,
    source.version,
  );
  expect(
    (
      await withTenant(db.pool, actor.workspaceId, (tx) =>
        kb.retrieve(tx, site.id, "support", "en"),
      )
    )[0]!.text,
  ).toContain("imported");
  expect(
    (await db.jobs.query("SELECT * FROM due_jobs(500)")).rows.some(
      (row) => row.ref_id === job.id,
    ),
  ).toBe(false);
  const stranger = await db.member();
  await expect(
    imports.get(stranger.actor, site.id, job.id),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});
test("failed update preserves publication and redacts transport details", async () => {
  const { actor, site } = await importFixture();
  const source = await kb.save(actor, site.id, {
    title: "Original",
    body: "Support original published",
    published: true,
  });
  const before = await epoch(actor.workspaceId, site.id);
  const imports = new ImportsService(db.pool, {
    async fetch() {
      throw new Error("https://user:password@secret.example/?token=private");
    },
  });
  const job = await imports.request(actor, site.id, {
    url: "https://knowledge.example/page",
    title: "Import",
    sourceId: source.id,
    expectedVersion: source.version,
    request_key: randomUUID(),
  });
  await imports.execute(actor.workspaceId, job.id);
  const failed = await imports.get(actor, site.id, job.id);
  expect(failed.state).toBe("failed");
  expect(failed.error_code).toBe("FETCH_FAILED");
  expect(JSON.stringify(failed)).not.toContain("password");
  expect(JSON.stringify(failed)).not.toContain("private");
  expect(await epoch(actor.workspaceId, site.id)).toBe(before);
  expect((await kb.get(actor, site.id, source.id)).body).toBe(
    "Support original published",
  );
  expect(
    (await db.jobs.query("SELECT * FROM due_jobs(500)")).rows.some(
      (row) => row.ref_id === job.id,
    ),
  ).toBe(false);
});
test("fetch runs outside transactions and revoked domain, membership or site cannot commit a candidate", async () => {
  for (const revoke of ["domain", "membership", "site"] as const) {
    const { actor, site } = await importFixture();
    let enter!: () => void, finish!: () => void;
    const ready = new Promise<void>((r) => (enter = r));
    const imports = new ImportsService(db.pool, {
      async fetch(url) {
        enter();
        await new Promise<void>((r) => (finish = r));
        return { url, text: "Support candidate" };
      },
    });
    const job = await imports.request(actor, site.id, {
      url: "https://knowledge.example/page",
      title: "Import",
      request_key: randomUUID(),
    });
    const executing = imports.execute(actor.workspaceId, job.id);
    await Promise.race([
      ready,
      executing.then(() => {
        throw new Error("Import completed without fetch");
      }),
    ]);
    // A real concurrent write must acquire the canonical workspace lock while fetch waits.
    await withTenant(db.pool, actor.workspaceId, async (tx) => {
      await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        actor.workspaceId,
      ]);
      if (revoke === "domain")
        await tx.query(
          "UPDATE site_origins SET verified_at=NULL WHERE site_id=$1",
          [site.id],
        );
      if (revoke === "membership")
        await tx.query("UPDATE memberships SET state='suspended' WHERE id=$1", [
          actor.membershipId,
        ]);
      if (revoke === "site")
        await tx.query("UPDATE sites SET state='disabled' WHERE id=$1", [
          site.id,
        ]);
    });
    finish();
    await executing;
    const jobRow = (
      await db.root.query("SELECT * FROM knowledge_import_jobs WHERE id=$1", [
        job.id,
      ])
    ).rows[0];
    expect(jobRow).toMatchObject({
      state: "failed",
      candidate_version_id: null,
      error_code: "ACCESS_REVOKED",
    });
    expect(
      (
        await db.root.query(
          "SELECT count(*) FROM knowledge_sources WHERE site_id=$1",
          [site.id],
        )
      ).rows[0].count,
    ).toBe("0");
  }
});
test("expired claim reclaims once and late old completion cannot replace the winning candidate", async () => {
  const { actor, site } = await importFixture();
  let enter!: () => void,
    finish!: () => void,
    calls = 0;
  const ready = new Promise<void>((r) => (enter = r));
  const imports = new ImportsService(db.pool, {
    async fetch(url) {
      if (++calls === 1) {
        enter();
        await new Promise<void>((r) => (finish = r));
        return { url, text: "Support OLD CLAIM" };
      }
      return { url, text: "Support WINNER" };
    },
  });
  const job = await imports.request(actor, site.id, {
    url: "https://knowledge.example/page",
    title: "Import",
    request_key: randomUUID(),
  });
  const first = imports.execute(actor.workspaceId, job.id);
  await Promise.race([
    ready,
    first.then(() => {
      throw new Error("Import completed without fetch");
    }),
  ]);
  await imports.execute(actor.workspaceId, job.id);
  expect(calls).toBe(1);
  await db.root.query(
    "UPDATE knowledge_import_jobs SET lease_until=now()-interval '1 second' WHERE id=$1",
    [job.id],
  );
  await imports.execute(actor.workspaceId, job.id);
  finish();
  await first;
  const result = await imports.get(actor, site.id, job.id);
  expect(result.state).toBe("ready");
  expect((await kb.get(actor, site.id, result.source_id!)).body).toBe(
    "Support WINNER",
  );
  expect(await kb.versions(actor, site.id, result.source_id!)).toHaveLength(1);
});
test("unverified URLs and stale target versions fail without disturbing existing publication", async () => {
  const { actor, site } = await fixture();
  let calls = 0;
  const imports = new ImportsService(db.pool, {
    async fetch(url) {
      calls++;
      return { url, text: "Support candidate" };
    },
  });
  await expect(
    imports.request(actor, site.id, {
      url: "https://knowledge.example/page",
      title: "Import",
      request_key: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "INVALID_URL" });
  await db.root.query(
    "UPDATE site_origins SET verified_at=now() WHERE site_id=$1",
    [site.id],
  );
  const source = await kb.save(actor, site.id, {
    title: "Support",
    body: "Support original",
    published: true,
  });
  const job = await imports.request(actor, site.id, {
    url: "https://knowledge.example/page",
    title: "Import",
    sourceId: source.id,
    expectedVersion: source.version,
    request_key: randomUUID(),
  });
  await kb.stage(
    actor,
    site.id,
    { title: "Draft", body: "Support independent draft" },
    source.id,
    source.version,
  );
  await imports.execute(actor.workspaceId, job.id);
  expect(await imports.get(actor, site.id, job.id)).toMatchObject({
    state: "failed",
    error_code: "VERSION_CONFLICT",
  });
  expect(calls).toBe(0);
  expect((await kb.get(actor, site.id, source.id)).body).toBe(
    "Support original",
  );
});
test("natural questions retrieve a relevant source despite extra unmatched words, excluding other sites before ranking", async () => {
  const { actor, site } = await fixture();
  const candidate = await kb.stage(actor, site.id, {
    title: "Payment",
    body: "Payment methods include bank cards",
    locale: "en",
  });
  await kb.publish(
    actor,
    site.id,
    candidate.source.id,
    candidate.version.id,
    candidate.source.version,
  );
  const otherSite = await new WorkspacesService(db.pool).createSite(actor, {
    name: "Foreign",
    origin: "https://other.example",
  });
  await kb.save(actor, otherSite.id, {
    title: "Foreign",
    body: "Which payment methods are accepted? Foreign secret",
    published: true,
  });
  const rows = await withTenant(db.pool, actor.workspaceId, (tx) =>
    kb.retrieve(tx, site.id, "Which payment methods are accepted?", "en"),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]!.source_id).toBe(candidate.source.id);
  expect(JSON.stringify(rows)).not.toContain("Foreign");
});
test("current effective Admin role is required for version and import job reads", async () => {
  const { actor, site } = await importFixture();
  const candidate = await kb.stage(actor, site.id, {
    title: "Knowledge",
    body: "Support article",
  });
  const imports = new ImportsService(db.pool, {
    async fetch(url) {
      return { url, text: "Support article" };
    },
  });
  const job = await imports.request(actor, site.id, {
    url: "https://knowledge.example/page",
    title: "Import",
    request_key: randomUUID(),
  });
  const member = await db.member("admin", actor.workspaceId);
  await new WorkspacesService(db.pool).changeMembership(
    actor,
    member.actor.membershipId,
    { role: "agent" },
  );
  await expect(
    kb.versions(member.actor, site.id, candidate.source.id),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    imports.get(member.actor, site.id, job.id),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});
test("imported publication stores final URL provenance while a new candidate preserves the active URL", async () => {
  const { actor, site } = await importFixture();
  const imports = new ImportsService(db.pool, {
    async fetch() {
      return {
        url: "https://knowledge.example/final",
        text: "Support published provenance",
      };
    },
  });
  const job = await imports.request(actor, site.id, {
    url: "https://knowledge.example/page",
    title: "Import",
    request_key: randomUUID(),
  });
  await imports.execute(actor.workspaceId, job.id);
  const ready = await imports.get(actor, site.id, job.id),
    source = await kb.get(actor, site.id, ready.source_id!);
  const published = await kb.publish(
    actor,
    site.id,
    source.id,
    ready.candidate_version_id!,
    source.version,
  );
  expect(published.url).toBe("https://knowledge.example/final");
  await kb.stage(
    actor,
    site.id,
    { title: "Draft", body: "Support new draft" },
    source.id,
    published.version,
  );
  expect((await kb.get(actor, site.id, source.id)).url).toBe(
    "https://knowledge.example/final",
  );
});
test("stale in-flight target edits and redirected unverified destinations cannot replace publication", async () => {
  for (const conflict of ["edit", "redirect"] as const) {
    const { actor, site } = await importFixture();
    const source = await kb.save(actor, site.id, {
      title: "Support",
      body: "Support active content",
      published: true,
    });
    const before = await epoch(actor.workspaceId, site.id);
    let enter!: () => void, finish!: () => void;
    const ready = new Promise<void>((r) => (enter = r));
    const imports = new ImportsService(db.pool, {
      async fetch(url) {
        enter();
        await new Promise<void>((r) => (finish = r));
        return {
          url: conflict === "redirect" ? "https://evil.example/page" : url,
          text: "Support replacement",
        };
      },
    });
    const job = await imports.request(actor, site.id, {
      url: "https://knowledge.example/page",
      title: "Import",
      sourceId: source.id,
      expectedVersion: source.version,
      request_key: randomUUID(),
    });
    const executing = imports.execute(actor.workspaceId, job.id);
    await ready;
    if (conflict === "edit")
      await kb.stage(
        actor,
        site.id,
        { title: "Support draft", body: "Support independent draft" },
        source.id,
        source.version,
      );
    finish();
    await executing;
    expect(await imports.get(actor, site.id, job.id)).toMatchObject({
      state: "failed",
      error_code: conflict === "edit" ? "VERSION_CONFLICT" : "ACCESS_REVOKED",
    });
    expect((await kb.get(actor, site.id, source.id)).body).toBe(
      "Support active content",
    );
    expect(await epoch(actor.workspaceId, site.id)).toBe(before);
  }
});
test("bounded import slots release on failure and exhausted crashed claims terminate without fetching", async () => {
  const { actor, site } = await importFixture();
  let calls = 0;
  const imports = new ImportsService(db.pool, {
    async fetch() {
      calls++;
      throw new Error("transport details");
    },
  });
  const first = await imports.request(actor, site.id, {
    url: "https://knowledge.example/page",
    title: "Import",
    request_key: randomUUID(),
  });
  await db.root.query(
    "INSERT INTO knowledge_import_jobs(workspace_id,site_id,requested_by,request_key,input_hash,url,title) SELECT workspace_id,site_id,requested_by,gen_random_uuid(),input_hash,url,title FROM knowledge_import_jobs CROSS JOIN generate_series(1,99) WHERE id=$1",
    [first.id],
  );
  await expect(
    imports.request(actor, site.id, {
      url: "https://knowledge.example/overflow",
      title: "Import",
      request_key: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "IMPORT_LIMIT" });
  await imports.execute(actor.workspaceId, first.id);
  const reclaimed = await imports.request(actor, site.id, {
    url: "https://knowledge.example/reclaimed",
    title: "Import",
    request_key: randomUUID(),
  });
  await db.root.query(
    "UPDATE knowledge_import_jobs SET state='running',attempts=3,lease_until=now()-interval '1 second' WHERE id=$1",
    [reclaimed.id],
  );
  await imports.execute(actor.workspaceId, reclaimed.id);
  expect(await imports.get(actor, site.id, reclaimed.id)).toMatchObject({
    state: "failed",
    error_code: "CLAIM_EXHAUSTED",
  });
  expect(calls).toBe(1);
});
test("publication and removal commands reject missing optimistic versions", async () => {
  const { actor, site } = await fixture();
  const source = await kb.stage(actor, site.id, {
    title: "Support",
    body: "Support content",
  });
  await expect(
    kb.publish(
      actor,
      site.id,
      source.source.id,
      source.version.id,
      undefined as unknown as number,
    ),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  await expect(
    kb.unpublish(
      actor,
      site.id,
      source.source.id,
      undefined as unknown as number,
    ),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  await expect(
    kb.remove(actor, site.id, source.source.id, undefined as unknown as number),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
});
test("a claim that expires during candidate writes cannot commit content or delete a newer due fence", async () => {
  const { actor, site } = await importFixture();
  let jobId = "";
  const imports = new ImportsService(db.pool, {
    async fetch(url) {
      await db.root.query(
        "UPDATE knowledge_import_jobs SET lease_until=clock_timestamp()+interval '150 milliseconds' WHERE id=$1",
        [jobId],
      );
      await db.root.query(
        "UPDATE scheduler_due SET fence=fence+1 WHERE kind='knowledge.import' AND ref_id=$1",
        [jobId],
      );
      return { url, text: "Support cannot commit after expiry" };
    },
  });
  const job = await imports.request(actor, site.id, {
    url: "https://knowledge.example/page",
    title: "Import",
    request_key: randomUUID(),
  });
  jobId = job.id;
  await db.root.query(
    "CREATE FUNCTION test_slow_knowledge_chunk() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END $$",
  );
  await db.root.query(
    "CREATE TRIGGER test_slow_knowledge_chunk BEFORE INSERT ON knowledge_chunks FOR EACH ROW EXECUTE FUNCTION test_slow_knowledge_chunk()",
  );
  try {
    await imports.execute(actor.workspaceId, job.id);
    const result = await imports.get(actor, site.id, job.id);
    expect(result).toMatchObject({
      state: "failed",
      candidate_version_id: null,
      error_code: "TIMEOUT",
    });
    expect(
      (
        await db.root.query(
          "SELECT fence FROM scheduler_due WHERE kind='knowledge.import' AND ref_id=$1",
          [job.id],
        )
      ).rows[0].fence,
    ).toBe(2);
    expect(
      (
        await db.root.query(
          "SELECT count(*) FROM knowledge_sources WHERE site_id=$1",
          [site.id],
        )
      ).rows[0].count,
    ).toBe("0");
  } finally {
    await db.root.query(
      "DROP TRIGGER test_slow_knowledge_chunk ON knowledge_chunks",
    );
    await db.root.query("DROP FUNCTION test_slow_knowledge_chunk()");
  }
});

import { Pool, escapeIdentifier } from "pg";
import { readFile } from "node:fs/promises";
test("legacy migration preserves existing citation chunk UUIDs and creates current immutable version references", async () => {
  const name = `osc_knowledge_backfill_${randomUUID().replaceAll("-", "")}`;
  await db.root.query(`CREATE DATABASE ${escapeIdentifier(name)}`);
  const connection = new URL(db.config.migrationUrl);
  connection.pathname = `/${name}`;
  const legacy = new Pool({ connectionString: connection.href, max: 1 });
  try {
    await legacy.query(
      "CREATE TABLE schema_migrations(version text PRIMARY KEY,checksum text NOT NULL)",
    );
    for (const file of [
      "0001-system.sql",
      "0002-identity.sql",
      "0004-conversations.sql",
      "0008-ai-knowledge.sql",
    ])
      await legacy.query(
        await readFile(`packages/db/migrations/${file}`, "utf8"),
      );
    const workspace = (
      await legacy.query(
        "INSERT INTO workspaces(name,mode) VALUES('Legacy','selfhosted') RETURNING id",
      )
    ).rows[0].id;
    const site = (
      await legacy.query(
        "INSERT INTO sites(workspace_id,name) VALUES($1,'Legacy') RETURNING id",
        [workspace],
      )
    ).rows[0].id;
    const source = (
      await legacy.query(
        "INSERT INTO knowledge_sources(workspace_id,site_id,title,body,published,version) VALUES($1,$2,'Support','Support legacy content',true,9) RETURNING id",
        [workspace, site],
      )
    ).rows[0].id;
    const chunk = (
      await legacy.query(
        "INSERT INTO knowledge_chunks(workspace_id,site_id,source_id,source_version,ordinal,body) VALUES($1,$2,$3,9,0,'Support legacy content') RETURNING id",
        [workspace, site, source],
      )
    ).rows[0].id;
    await legacy.query(
      await readFile(
        "packages/db/migrations/0027-knowledge-versions.sql",
        "utf8",
      ),
    );
    const result = (
      await legacy.query(
        "SELECT c.id,c.source_version,c.source_version_id,s.current_version_id,v.state,v.version FROM knowledge_chunks c JOIN knowledge_sources s ON s.id=c.source_id JOIN knowledge_source_versions v ON v.id=c.source_version_id WHERE c.id=$1",
        [chunk],
      )
    ).rows[0];
    expect(result).toMatchObject({
      id: chunk,
      source_version: 9,
      state: "ready",
      version: 9,
    });
    expect(result.current_version_id).toBe(result.source_version_id);
  } finally {
    await legacy.end();
    await db.root.query(`DROP DATABASE ${escapeIdentifier(name)}`);
  }
});
test("chunk overlap preserves a complete answer spanning the UTF8 split boundary", async () => {
  const { actor, site } = await fixture();
  const fact =
    "Shipping returns must include the original order number and be sent within thirty days of delivery. Our support team provides a prepaid shipping label after the return is approved.";
  await kb.save(actor, site.id, {
    title: "Shipping returns",
    body: `${"padding ".repeat(385)}\n${fact}`,
    published: true,
  });
  const chunks = await withTenant(db.pool, actor.workspaceId, (tx) =>
    kb.retrieve(tx, site.id, "shipping returns", "en"),
  );
  expect(chunks.some((chunk) => chunk.text.includes(fact))).toBe(true);
});
test("an indexing chunk cannot be moved into an immutable ready version", async () => {
  const { actor, site } = await fixture();
  const ready = await kb.stage(actor, site.id, {
    title: "Support",
    body: "Support ready content",
  });
  const staged = await withTenant(db.pool, actor.workspaceId, async (tx) => {
    const indexing = (
      await tx.query(
        "INSERT INTO knowledge_source_versions(workspace_id,site_id,source_id,version,title,body,locale,content_hash,state) SELECT workspace_id,site_id,source_id,100,title,body,locale,content_hash,'indexing' FROM knowledge_source_versions WHERE id=$1 RETURNING id",
        [ready.version.id],
      )
    ).rows[0].id;
    return (
      await tx.query(
        "INSERT INTO knowledge_chunks(workspace_id,site_id,source_id,source_version_id,source_version,ordinal,body,locale) VALUES($1,$2,$3,$4,100,900,'forged content','simple') RETURNING id",
        [actor.workspaceId, site.id, ready.source.id, indexing],
      )
    ).rows[0].id;
  });
  await expect(
    withTenant(db.pool, actor.workspaceId, (tx) =>
      tx.query(
        "UPDATE knowledge_chunks SET source_version_id=$2,source_version=1 WHERE id=$1",
        [staged, ready.version.id],
      ),
    ),
  ).rejects.toThrow();
});
test("ready candidate and publication chunks resist direct deletion while archived chunks allow cleanup", async () => {
  const { actor, site } = await fixture();
  const ready = await kb.stage(actor, site.id, {
    title: "Support",
    body: "Support protected content",
  });
  const deleteChunks = () =>
    withTenant(db.pool, actor.workspaceId, (tx) =>
      tx.query("DELETE FROM knowledge_chunks WHERE source_version_id=$1", [
        ready.version.id,
      ]),
    );
  await expect(deleteChunks()).rejects.toThrow();
  const source = await kb.publish(
    actor,
    site.id,
    ready.source.id,
    ready.version.id,
    ready.source.version,
  );
  await expect(deleteChunks()).rejects.toThrow();
  expect(
    await withTenant(db.pool, actor.workspaceId, (tx) =>
      kb.retrieve(tx, site.id, "support", "en"),
    ),
  ).toHaveLength(1);
  await kb.remove(actor, site.id, source.id, source.version);
  expect((await deleteChunks()).rowCount).toBe(1);
});
test("database admission permits one live import per workspace across worker replicas", async () => {
  const { actor, site } = await importFixture();
  let enter!: () => void,
    finish!: () => void,
    calls = 0;
  const ready = new Promise<void>((r) => (enter = r));
  const imports = new ImportsService(db.pool, {
    async fetch(url) {
      if (++calls === 1) {
        enter();
        await new Promise<void>((r) => (finish = r));
      }
      return { url, text: "Support imported" };
    },
  });
  const first = await imports.request(actor, site.id, {
    url: "https://knowledge.example/first",
    title: "First",
    request_key: randomUUID(),
  });
  const secondSite = await new WorkspacesService(db.pool).createSite(actor, {
    name: "Another site",
    origin: "https://second-import.example",
  });
  await db.root.query(
    "UPDATE site_origins SET verified_at=now() WHERE site_id=$1",
    [secondSite.id],
  );
  const second = await imports.request(actor, secondSite.id, {
    url: "https://second-import.example/second",
    title: "Second",
    request_key: randomUUID(),
  });
  const running = imports.execute(actor.workspaceId, first.id);
  await ready;
  try {
    await imports.execute(actor.workspaceId, second.id);
    expect((await imports.get(actor, secondSite.id, second.id)).state).toBe(
      "queued",
    );
    expect(calls).toBe(1);
    expect(
      (await db.jobs.query("SELECT * FROM due_jobs(500)")).rows.some(
        (row) => row.ref_id === second.id,
      ),
    ).toBe(true);
  } finally {
    finish();
    await running;
  }
  await imports.execute(actor.workspaceId, second.id);
  expect((await imports.get(actor, secondSite.id, second.id)).state).toBe(
    "ready",
  );
  expect(calls).toBe(2);
});

test.each(["new", "existing"])(
  "%s source stage and publication store exactly 100 KiB ASCII and reject one byte more",
  async (mode) => {
    const { actor, site } = await fixture();
    const body = "support ".repeat(12800);
    const candidate =
      mode === "existing"
        ? await kb.stage(actor, site.id, {
            title: "Initial",
            body: "Support initial",
          })
        : undefined;
    // normalizeSource trims trailing space, so use a nonspace final byte to reach the exact cap.
    const exact = `${body.slice(0, -1)}!`;
    const full = await kb.stage(
      actor,
      site.id,
      { title: "Exact boundary", body: exact },
      candidate?.source.id,
      candidate?.source.version,
    );
    expect(Buffer.byteLength(full.version.body)).toBe(102400);
    const published = await kb.publish(
      actor,
      site.id,
      full.source.id,
      full.version.id,
      full.source.version,
    );
    expect(published.body).toBe(exact);
    await expect(
      kb.stage(
        actor,
        site.id,
        { title: "Over boundary", body: `${exact}!` },
        published.id,
        published.version,
      ),
    ).rejects.toMatchObject({ code: "INVALID_SOURCE" });
  },
);
test("import stores and manually publishes exactly 100 KiB normalized ASCII content", async () => {
  const { actor, site } = await importFixture();
  const body = `${"support ".repeat(12800).slice(0, -1)}!`;
  const imports = new ImportsService(db.pool, {
    async fetch(url) {
      return { url, text: body };
    },
  });
  const job = await imports.request(actor, site.id, {
    url: "https://knowledge.example/boundary",
    title: "Boundary import",
    request_key: randomUUID(),
  });
  await imports.execute(actor.workspaceId, job.id);
  const ready = await imports.get(actor, site.id, job.id);
  expect(ready.state).toBe("ready");
  expect(ready.error_code).toBeNull();
  const source = await kb.get(actor, site.id, ready.source_id!);
  expect(Buffer.byteLength(source.body)).toBe(102400);
  expect(
    (
      await kb.publish(
        actor,
        site.id,
        source.id,
        ready.candidate_version_id!,
        source.version,
      )
    ).body,
  ).toBe(body);
});
test("historical ready chunks remain intact through newer publication and successful historical republication", async () => {
  const { actor, site } = await fixture();
  const first = await kb.stage(actor, site.id, {
    title: "Old support",
    body: "support old content ".repeat(200),
  });
  const published = await kb.publish(
    actor,
    site.id,
    first.source.id,
    first.version.id,
    first.source.version,
  );
  const second = await kb.stage(
    actor,
    site.id,
    { title: "New support", body: "Support new content" },
    first.source.id,
    published.version,
  );
  const current = await kb.publish(
    actor,
    site.id,
    first.source.id,
    second.version.id,
    second.source.version,
  );
  await expect(
    withTenant(db.pool, actor.workspaceId, (tx) =>
      tx.query(
        "DELETE FROM knowledge_chunks WHERE source_version_id=$1 AND ordinal=0",
        [first.version.id],
      ),
    ),
  ).rejects.toThrow();
  await expect(
    withTenant(db.pool, actor.workspaceId, (tx) =>
      tx.query("DELETE FROM knowledge_chunks WHERE source_version_id=$1", [
        first.version.id,
      ]),
    ),
  ).rejects.toThrow();
  await kb.publish(
    actor,
    site.id,
    first.source.id,
    first.version.id,
    current.version,
  );
  const retrieved = await withTenant(db.pool, actor.workspaceId, (tx) =>
    kb.retrieve(tx, site.id, "support old", "en"),
  );
  expect(
    retrieved.every((chunk) => chunk.source_version_id === first.version.id),
  ).toBe(true);
  expect(retrieved.length).toBeGreaterThan(1);
});

test("populated legacy Unicode knowledge upgrades unchanged and remains usable for unpublish and bounded new staging", async () => {
  const name = `osc_knowledge_unicode_${randomUUID().replaceAll("-", "")}`;
  await db.root.query(`CREATE DATABASE ${escapeIdentifier(name)}`);
  const connection = new URL(db.config.migrationUrl);
  connection.pathname = `/${name}`;
  const tenantConnection = new URL(db.config.tenantUrl);
  tenantConnection.pathname = `/${name}`;
  const legacy = new Pool({ connectionString: connection.href, max: 1 }),
    tenant = new Pool({ connectionString: tenantConnection.href, max: 1 });
  try {
    await legacy.query(
      "CREATE TABLE schema_migrations(version text PRIMARY KEY,checksum text NOT NULL)",
    );
    for (const file of [
      "0001-system.sql",
      "0002-identity.sql",
      "0004-conversations.sql",
      "0008-ai-knowledge.sql",
    ])
      await legacy.query(
        await readFile(`packages/db/migrations/${file}`, "utf8"),
      );
    const workspace = (
      await legacy.query(
        "INSERT INTO workspaces(name,mode) VALUES('Legacy Unicode','selfhosted') RETURNING id",
      )
    ).rows[0].id;
    const site = (
      await legacy.query(
        "INSERT INTO sites(workspace_id,name) VALUES($1,'Legacy Unicode') RETURNING id",
        [workspace],
      )
    ).rows[0].id;
    const userId = `legacy-${randomUUID()}`;
    await legacy.query(
      "INSERT INTO \"user\"(id,name,email) VALUES($1,'Legacy Unicode',$2)",
      [userId, `${userId}@example.test`],
    );
    const membership = (
      await legacy.query(
        "INSERT INTO memberships(workspace_id,user_id,role) VALUES($1,$2,'owner') RETURNING id",
        [workspace, userId],
      )
    ).rows[0].id;
    const actor = {
      kind: "member" as const,
      workspaceId: workspace,
      membershipId: membership,
      userId,
      role: "owner" as const,
    };
    const body = "я".repeat(60000);
    const source = (
      await legacy.query(
        "INSERT INTO knowledge_sources(workspace_id,site_id,title,body,published,version) VALUES($1,$2,'Legacy Unicode',$3,true,9) RETURNING id",
        [workspace, site, body],
      )
    ).rows[0].id;
    const ids: string[] = [];
    for (let ordinal = 0; ordinal < 15; ordinal++)
      ids.push(
        (
          await legacy.query(
            "INSERT INTO knowledge_chunks(workspace_id,site_id,source_id,source_version,ordinal,body) VALUES($1,$2,$3,9,$4,$5) RETURNING id",
            [
              workspace,
              site,
              source,
              ordinal,
              body.slice(ordinal * 4000, (ordinal + 1) * 4000),
            ],
          )
        ).rows[0].id,
      );
    for (const file of [
      "0027-knowledge-versions.sql",
      "0029-knowledge-chunk-immutability.sql",
      "0030-knowledge-import-scheduler.sql",
      "0031-knowledge-boundaries-and-retention.sql",
    ])
      await legacy.query(
        await readFile(`packages/db/migrations/${file}`, "utf8"),
      );
    const knowledge = new KnowledgeService(tenant);
    const upgraded = await knowledge.get(actor, site, source);
    expect(upgraded).toMatchObject({ body, published: true, version: 9 });
    const versions = await knowledge.versions(actor, site, source);
    expect(versions).toHaveLength(1);
    expect(versions[0].body).toBe(body);
    const chunks = await withTenant(
      tenant,
      workspace,
      async (tx) =>
        (
          await tx.query(
            "SELECT id,body FROM knowledge_chunks WHERE source_id=$1 ORDER BY ordinal",
            [source],
          )
        ).rows,
    );
    expect(chunks.map((chunk) => chunk.id)).toEqual(ids);
    expect(chunks.map((chunk) => chunk.body).join("")).toBe(body);
    const unpublished = await knowledge.unpublish(
      actor,
      site,
      source,
      upgraded.version,
    );
    expect(unpublished.body).toBe(body);
    expect(unpublished.published).toBe(false);
    await expect(
      knowledge.stage(
        actor,
        site,
        { title: "Oversized new Unicode", body },
        source,
        unpublished.version,
      ),
    ).rejects.toMatchObject({ code: "INVALID_SOURCE" });
    const staged = await knowledge.stage(
      actor,
      site,
      { title: "Bounded new content", body: "Support shorter candidate" },
      source,
      unpublished.version,
    );
    expect(staged.version.body).toBe("Support shorter candidate");
    expect(staged.source.body).toBe(body);
    expect(
      (
        await knowledge.publish(
          actor,
          site,
          source,
          staged.version.id,
          staged.source.version,
        )
      ).body,
    ).toBe("Support shorter candidate");
    expect(
      (await knowledge.versions(actor, site, source)).find(
        (version) => version.id === upgraded.current_version_id,
      )!.body,
    ).toBe(body);
  } finally {
    await Promise.all([tenant.end(), legacy.end()]);
    await db.root.query(`DROP DATABASE ${escapeIdentifier(name)}`);
  }
});
