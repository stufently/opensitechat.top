import { Pool, escapeIdentifier } from "pg";
import { randomUUID } from "node:crypto";
import { testConfig } from "../../packages/test-support/src/config.js";
import { migrate } from "../../packages/db/src/migrate.js";
import { createAuth } from "../../apps/api/src/plugins/auth.js";
import type { Member } from "../../packages/contracts/src/common.js";
export function attachmentDatabase() {
  const base = testConfig(),
    name = `osc_images_${randomUUID().replaceAll("-", "")}`,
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
      await admin.query(`CREATE DATABASE ${escapeIdentifier(name)}`);
      await migrate(config.migrationUrl, [
        config.tenantUrl,
        config.authUrl,
        config.jobUrl,
        config.realtimeUrl,
      ]);
    },
    async stop() {
      await Promise.all([pool.end(), auth.end(), jobs.end(), root.end()]);
      await admin.query(`DROP DATABASE ${escapeIdentifier(name)}`);
      await admin.end();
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
        ).rows[0].id;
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
      ).rows[0];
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
