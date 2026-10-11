import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { createAuth } from "../../../apps/api/src/plugins/auth.js";
import type { Member } from "../../contracts/src/common.js";
import type { AppConfig } from "../../contracts/src/config.js";
import { testConfig } from "./config.js";
export async function memberFixture(
  role: "owner" | "admin" | "agent" = "owner",
  workspaceId?: string,
  config: AppConfig = testConfig(),
) {
  const c = config,
    pool = new Pool({ connectionString: c.authUrl });
  const auth = createAuth(pool, c);
  const email = `fixture-${randomUUID()}@example.test`,
    password = "Strong-fixture-password!42";
  try {
    const result = await auth.api.signUpEmail({
      body: { email, password, name: "Fixture" },
    });
    const id =
      workspaceId ??
      (
        await pool.query("SELECT create_workspace($1,$2,$3)AS id", [
          result.user.id,
          "Fixture workspace",
          "selfhosted",
        ])
      ).rows[0].id;
    if (workspaceId) {
      const root = new Pool({ connectionString: c.migrationUrl });
      try {
        await root.query(
          "INSERT INTO memberships(workspace_id,user_id,role)VALUES($1,$2,$3)",
          [id, result.user.id, role],
        );
      } finally {
        await root.end();
      }
    }
    const row = (
      await pool.query(
        "SELECT * FROM auth_workspace_memberships WHERE workspace_id=$1 AND user_id=$2",
        [id, result.user.id],
      )
    ).rows[0];
    return {
      actor: {
        kind: "member",
        userId: result.user.id,
        membershipId: row.id,
        workspaceId: id,
        role: row.role,
      } as Member,
      email,
      password,
    };
  } finally {
    await pool.end();
  }
}
