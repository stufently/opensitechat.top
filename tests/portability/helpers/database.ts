import { Pool, escapeIdentifier } from "pg";
import { randomUUID } from "node:crypto";
import { testConfig } from "../../../packages/test-support/src/config.js";
import { migrate } from "../../../packages/db/src/migrate.js";
import { createAuth } from "../../../apps/api/src/plugins/auth.js";
import type { Member } from "../../../packages/contracts/src/common.js";
export function attachmentDatabase() {
  const base = testConfig(),
    name = `osc_portability_${randomUUID().replaceAll("-", "")}`,
    admin = new Pool({ connectionString: base.migrationUrl });
  const change = (dsn: string) => {
    const url = new URL(dsn);
    url.pathname = `/${name}`;
    return url.href;
  };
  const config = {
    ...base,
    migrationUrl: change(base.migrationUrl),
    tenantUrl: change(base.tenantUrl),
    authUrl: change(base.authUrl),
    jobUrl: change(base.jobUrl),
    realtimeUrl: change(base.realtimeUrl),
  };
  const pool = new Pool({ connectionString: config.tenantUrl }),
    auth = new Pool({ connectionString: config.authUrl }),
    jobs = new Pool({ connectionString: config.jobUrl }),
    root = new Pool({ connectionString: config.migrationUrl });
  return {
    config,
    pool,
    auth,
    jobs,
    root,
    async start() {
      const template =
        process.env.OSC_TEST_CLONE_SCHEMA === "1"
          ? " TEMPLATE osc_test_template"
          : "";
      await admin.query(`CREATE DATABASE ${escapeIdentifier(name)}${template}`);
      // Verify every migration checksum and refresh runtime roles on the clone.
      await migrate(config.migrationUrl, [
        config.tenantUrl,
        config.authUrl,
        config.jobUrl,
        config.realtimeUrl,
      ]);
    },
    async stop() {
      const failures: unknown[] = [];
      try {
        const closed = await Promise.allSettled(
          [pool, auth, jobs, root].map((item) =>
            Promise.resolve().then(() => item.end()),
          ),
        );
        for (const result of closed)
          if (result.status === "rejected") failures.push(result.reason);
        try {
          const deadline = Date.now() + 5000;
          for (;;) {
            const active = await admin.query(
              "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1",
              [name],
            );
            if (active.rows[0]!.n === 0) break;
            if (Date.now() >= deadline)
              throw new Error(
                "Owned disposable database still has live backends",
              );
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          await admin.query(
            `DROP DATABASE IF EXISTS ${escapeIdentifier(name)}`,
          );
        } catch (error) {
          failures.push(error);
        }
      } finally {
        try {
          await admin.end();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length)
        throw new AggregateError(
          failures,
          "Disposable database cleanup failed",
        );
    },
    async member(
      role: "owner" | "agent" | "admin" = "owner",
      workspaceId?: string,
    ) {
      const result = await createAuth(auth, config).api.signUpEmail({
        body: {
          email: `image-${randomUUID()}@example.test`,
          password: "Strong-fixture-password!42",
          name: "Images",
        },
      });
      const id =
        workspaceId ??
        (
          await auth.query("SELECT create_workspace($1,$2,$3)AS id", [
            result.user.id,
            "Images",
            "selfhosted",
          ])
        ).rows[0]!.id;
      if (workspaceId)
        await root.query(
          "INSERT INTO memberships(workspace_id,user_id,role)VALUES($1,$2,$3)",
          [id, result.user.id, role],
        );
      const row = (
        await auth.query(
          "SELECT * FROM auth_workspace_memberships WHERE workspace_id=$1 AND user_id=$2",
          [id, result.user.id],
        )
      ).rows[0]!;
      return {
        actor: {
          kind: "member",
          workspaceId: id,
          membershipId: row.id,
          userId: result.user.id,
          role: row.role,
        } as Member,
      };
    },
  };
}
