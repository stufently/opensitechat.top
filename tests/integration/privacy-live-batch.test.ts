import { test, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";

test("batched privacy matches released metadata for live and mismatched bindings", async () => {
  const db = attachmentDatabase();
  const realtime = new Pool({ connectionString: db.config.realtimeUrl });
  try {
    await db.start();
    const source = await readFile(
      "packages/db/migrations/0042-privacy.sql",
      "utf8",
    );
    const start = source.indexOf(
      "CREATE FUNCTION public.privacy_live_scopes(p_scopes jsonb)",
    );
    const end = source.indexOf(
      "\nCREATE FUNCTION public.claim_privacy_job()",
      start,
    );
    await db.root.query(
      source
        .slice(start, end)
        .replace(
          "public.privacy_live_scopes(",
          "public.privacy_live_scopes_legacy_test(",
        ),
    );
    await db.root.query(
      "REVOKE ALL ON FUNCTION public.privacy_live_scopes_legacy_test(jsonb) FROM PUBLIC",
    );
    await db.root.query(
      "ALTER FUNCTION public.privacy_live_scopes_legacy_test(jsonb) OWNER TO osc_privacy",
    );
    await db.root.query(
      "GRANT EXECUTE ON FUNCTION public.privacy_live_scopes_legacy_test(jsonb) TO osc_realtime",
    );
    const owner = (await db.member()).actor;
    const other = (await db.member()).actor;
    const site = (
      await db.root.query(
        "INSERT INTO sites(workspace_id,name)VALUES($1,'Batch')RETURNING id",
        [owner.workspaceId],
      )
    ).rows[0].id;
    const visitor = (
      await db.root.query(
        "INSERT INTO visitors(workspace_id,site_id)VALUES($1,$2)RETURNING id",
        [owner.workspaceId, site],
      )
    ).rows[0].id;
    const conversation = (
      await withTenant(db.root, owner.workspaceId, (tx) =>
        tx.query(
          "INSERT INTO conversations(workspace_id,site_id,visitor_id)VALUES($1,$2,$3)RETURNING id",
          [owner.workspaceId, site, visitor],
        ),
      )
    ).rows[0].id;
    const query = (fn: string, values: unknown[]) =>
      realtime.query("SELECT * FROM public." + fn + "($1::jsonb)", [
        JSON.stringify(values),
      ]);
    const fixtures: Record<string, string>[] = [
      { workspace_id: owner.workspaceId },
      { workspace_id: randomUUID() },
      { workspace_id: other.workspaceId, site_id: site },
      { workspace_id: owner.workspaceId, visitor_id: randomUUID() },
    ];
    for (const sid of [undefined, site, randomUUID()])
      for (const vid of [undefined, visitor, randomUUID()])
        for (const cid of [undefined, conversation, randomUUID()])
          fixtures.push({
            workspace_id: owner.workspaceId,
            ...(sid ? { site_id: sid } : {}),
            ...(vid ? { visitor_id: vid } : {}),
            ...(cid ? { conversation_id: cid } : {}),
          });
    const compare = async () => {
      const a = await query("privacy_live_scopes_legacy_test", fixtures);
      const b = await query("privacy_live_scopes", fixtures);
      expect(b.rows).toEqual(a.rows);
    };
    await compare();
    await db.root.query(
      "UPDATE conversations SET retention_floor=42,public_retention_floor=17,visibility_epoch=3 WHERE id=$1",
      [conversation],
    );
    await compare();
    await db.root.query("UPDATE visitors SET deleted_at=now() WHERE id=$1", [
      visitor,
    ]);
    await compare();
    await db.root.query("UPDATE visitors SET deleted_at=NULL WHERE id=$1", [
      visitor,
    ]);
    await db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
      site,
    ]);
    await compare();
    if (process.env.OSC_PRIVACY_BATCH_TIMINGS) {
      const live = Array.from({ length: 2000 }, () => ({
        workspace_id: owner.workspaceId,
        site_id: site,
        visitor_id: visitor,
        conversation_id: conversation,
      }));
      await db.root.query("UPDATE sites SET state='active' WHERE id=$1", [
        site,
      ]);
      const samples: Record<string, number[]> = {};
      for (const fn of [
        "privacy_live_scopes_legacy_test",
        "privacy_live_scopes",
      ]) {
        await query(fn, live);
        samples[fn] = [];
        for (let i = 0; i < 5; i++) {
          const start = performance.now();
          await query(fn, live);
          samples[fn].push(performance.now() - start);
        }
      }
      const { writeFile } = await import("node:fs/promises");
      await writeFile(
        process.env.OSC_PRIVACY_BATCH_TIMINGS,
        JSON.stringify({ scope_count: 2000, samples_ms: samples }, null, 2),
        { mode: 0o600 },
      );
    }
    const full = Array.from({ length: 2000 }, () => ({
      workspace_id: owner.workspaceId,
    }));
    expect((await query("privacy_live_scopes", full)).rows).toEqual(
      (await query("privacy_live_scopes_legacy_test", full)).rows,
    );
    expect((await query("privacy_live_scopes", [])).rows).toEqual([]);
    for (const value of [
      null,
      {},
      [{}],
      [{ workspace_id: null }],
      [{ workspace_id: "bad" }],
      [{ workspace_id: owner.workspaceId, site_id: null }],
      [{ workspace_id: owner.workspaceId, body: "forbidden" }],
      Array.from({ length: 2001 }, () => ({ workspace_id: owner.workspaceId })),
    ])
      for (const fn of [
        "privacy_live_scopes",
        "privacy_live_scopes_legacy_test",
      ])
        await expect(
          realtime.query("SELECT * FROM public." + fn + "($1::jsonb)", [
            JSON.stringify(value),
          ]),
        ).rejects.toThrow("malformed scope");
    await expect(
      db.pool.query("SELECT * FROM privacy_live_scopes('[]')"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      realtime.query("SELECT * FROM visitors"),
    ).rejects.toMatchObject({ code: "42501" });
  } finally {
    await realtime.end();
    await db.stop();
  }
}, 30000);
