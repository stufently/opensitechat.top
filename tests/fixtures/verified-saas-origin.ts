import type { Pool } from "pg";
import type { Member } from "../../packages/contracts/src/common.js";
import { DomainChallengeService } from "../../packages/domain/src/sites/domains.js";
/** Quota tests need a legitimately verified origin before exercising visitor commands. */
export async function verifySaaSFixtureOrigin(
  db: { root: Pool; pool: Pool; config: { hashingKey: string } },
  actor: Member,
  siteId: string,
  origin: string,
) {
  await db.root.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [
    actor.userId,
  ]);
  await db.root.query(
    "INSERT INTO saas_origin_gates(workspace_id) VALUES($1) ON CONFLICT(workspace_id) DO NOTHING",
    [actor.workspaceId],
  );
  let token = "";
  const domains = new DomainChallengeService(
    db.pool,
    {
      readTxt: async () => [token],
      readFile: async (url) => ({ text: token, url }),
    },
    db.config,
  );
  const issued = await domains.issue(actor, siteId, { origin, method: "dns" });
  token = issued.token;
  await domains.verify(actor, issued.challengeId);
}
