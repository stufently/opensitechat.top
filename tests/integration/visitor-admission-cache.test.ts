import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";

test("reused visitor admission plans keep tenant, mode and live origin gates current", async () => {
  const db = attachmentDatabase();
  try {
    await db.start();
    const source = await readFile(
      "packages/db/migrations/0050-saas-onboarding.sql",
      "utf8",
    );
    const start = source.indexOf(
      "CREATE FUNCTION public.visitor_site_admitted",
    );
    const end = source.indexOf(
      "ALTER FUNCTION public.visitor_site_admitted",
      start,
    );
    await db.root.query(
      source
        .slice(start, end)
        .replace(
          "public.visitor_site_admitted",
          "public.visitor_site_admitted_legacy_test",
        ),
    );
    await db.root.query(
      "ALTER FUNCTION public.visitor_site_admitted_legacy_test(uuid,text) OWNER TO osc_privacy; REVOKE ALL ON FUNCTION public.visitor_site_admitted_legacy_test(uuid,text) FROM PUBLIC; GRANT EXECUTE ON FUNCTION public.visitor_site_admitted_legacy_test(uuid,text) TO osc_tenant",
    );
    const a = (await db.member()).actor,
      b = (await db.member()).actor;
    const sites: string[] = [];
    for (const actor of [a, b]) {
      sites.push(
        (
          await db.root.query(
            "INSERT INTO sites(workspace_id,name)VALUES($1,'Plan cache') RETURNING id",
            [actor.workspaceId],
          )
        ).rows[0].id,
      );
    }
    const check = async (
      workspace: string,
      site: string,
      origin: string | null,
      expected: boolean,
    ) => {
      const row = await withTenant(db.pool, workspace, async (tx) => {
        await tx.query("SET LOCAL plan_cache_mode='force_generic_plan'");
        return (
          await tx.query(
            "SELECT public.visitor_site_admitted($1,$2) AS current, public.visitor_site_admitted_legacy_test($1,$2) AS legacy",
            [site, origin],
          )
        ).rows[0];
      });
      expect(row.current).toBe(expected);
      expect(row.current).toBe(row.legacy);
    };
    // More than five calls on a reused connection exercise generic plans.
    for (let i = 0; i < 20; i++) {
      await check(a.workspaceId, sites[0]!, null, true);
      await check(b.workspaceId, sites[0]!, null, false);
      await check(
        b.workspaceId,
        sites[1]!,
        "https://unconfigured.example.test",
        true,
      );
    }
    await db.root.query("UPDATE workspaces SET mode='saas' WHERE id=$1", [
      a.workspaceId,
    ]);
    await check(a.workspaceId, sites[0]!, null, false);
    const origin = "https://cached.example.test";
    const originId = (
      await db.root.query(
        "INSERT INTO site_origins(workspace_id,site_id,origin,verified_at) VALUES($1,$2,$3,now()) RETURNING id",
        [a.workspaceId, sites[0], origin],
      )
    ).rows[0].id;
    const proofId = randomUUID();
    await db.root.query(
      "INSERT INTO site_domain_challenges(id,workspace_id,site_id,origin_id,origin,method,token_hash,barrier_at,expires_at,consumed_at) VALUES($1,$2,$3,$4,$5,'dns',$6,now(),now()+interval'1 hour',now())",
      [proofId, a.workspaceId, sites[0], originId, origin, "0".repeat(64)],
    );
    await db.root.query(
      "INSERT INTO saas_origin_gates(workspace_id,state,site_id,origin_id,origin,proof_id,activated_at) VALUES($1,'active',$2,$3,$4,$5,now())",
      [a.workspaceId, sites[0], originId, origin, proofId],
    );
    for (let i = 0; i < 10; i++) {
      await check(a.workspaceId, sites[0]!, null, true);
      await check(a.workspaceId, sites[0]!, origin, true);
      await check(
        a.workspaceId,
        sites[0]!,
        "https://wrong.example.test",
        false,
      );
    }
    await db.root.query(
      "UPDATE site_origins SET verified_at=NULL WHERE id=$1",
      [originId],
    );
    await check(a.workspaceId, sites[0]!, null, false);
    await db.root.query(
      "UPDATE site_origins SET verified_at=now() WHERE id=$1",
      [originId],
    );
    await check(a.workspaceId, sites[0]!, null, true);
    await db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
      sites[0],
    ]);
    await check(a.workspaceId, sites[0]!, null, false);
    await db.root.query("UPDATE sites SET state='active' WHERE id=$1", [
      sites[0],
    ]);
    await db.root.query(
      "UPDATE workspaces SET lifecycle='deleted' WHERE id=$1",
      [a.workspaceId],
    );
    await check(a.workspaceId, sites[0]!, null, false);
    await check(b.workspaceId, sites[1]!, null, true);
    await expect(
      db.root.query(
        "SELECT public.visitor_site_admitted($1,NULL) AS admitted",
        [sites[1]],
      ),
    ).resolves.toMatchObject({ rows: [{ admitted: false }] });
    await expect(
      db.auth.query("SELECT public.visitor_site_admitted($1,NULL)", [sites[1]]),
    ).rejects.toMatchObject({ code: "42501" });
    if (process.env.OSC_VISITOR_ADMISSION_TIMINGS) {
      const samples: Record<string, number[]> = {};
      await withTenant(db.pool, b.workspaceId, async (tx) => {
        for (const fn of [
          "visitor_site_admitted_legacy_test",
          "visitor_site_admitted",
        ]) {
          samples[fn] = [];
          for (let i = 0; i < 15; i++) {
            const result = await tx.query(
              `EXPLAIN (ANALYZE,FORMAT JSON) SELECT public.${fn}($1,NULL)`,
              [sites[1]],
            );
            if (i >= 5)
              samples[fn].push(
                result.rows[0]["QUERY PLAN"][0]["Execution Time"],
              );
          }
        }
      });
      await writeFile(
        process.env.OSC_VISITOR_ADMISSION_TIMINGS,
        JSON.stringify({ samples_ms: samples }, null, 2),
        { mode: 0o600 },
      );
    }
  } finally {
    await db.stop();
  }
});
