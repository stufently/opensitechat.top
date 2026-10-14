import { beforeAll, afterAll, expect, test } from "vitest";
import { attachmentDatabase } from "../portability/helpers/database.js";
import { OnboardingService } from "../../packages/domain/src/sites/onboarding.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { DomainChallengeService } from "../../packages/domain/src/sites/domains.js";

const db = attachmentDatabase();
beforeAll(() => db.start(), 120_000);
afterAll(() => db.stop(), 60_000);
async function fixture() {
  const original = (await db.member()).actor;
  await db.root.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [
    original.userId,
  ]);
  const { workspaceId } = await new OnboardingService(
    db.pool,
    db.auth,
    "saas",
  ).provision(original.userId, "Domain proof");
  const membership = (
    await db.auth.query(
      "SELECT id,role FROM auth_workspace_memberships WHERE workspace_id=$1 AND user_id=$2",
      [workspaceId, original.userId],
    )
  ).rows[0];
  const actor = {
    ...original,
    workspaceId,
    membershipId: membership.id,
    role: membership.role,
  };
  const site = await new WorkspacesService(db.pool).createSite(actor, {
    name: "Proof",
    origin: "https://domain-proof.example.test",
  });
  let token = "";
  const service = new DomainChallengeService(
    db.pool,
    {
      readTxt: async () => [token],
      readFile: async (url: string) => ({ text: token, url }),
    },
    { hashingKey: db.config.hashingKey },
  );
  const visitors = new VisitorService(db.pool, db.auth, {
    ...db.config,
    mode: "saas",
  });
  return {
    actor,
    site,
    service,
    visitors,
    setToken: (value: string) => {
      token = value;
    },
  };
}
test.each(["dns", "file"] as const)(
  "%s proof is one-use and atomically opens then closes the actual visitor gate",
  async (method) => {
    const f = await fixture();
    await db.root.query(
      "UPDATE site_origins SET verified_at=now() WHERE site_id=$1",
      [f.site.id],
    );
    await expect(
      f.visitors.createSession(
        f.site.public_key,
        "https://domain-proof.example.test",
      ),
    ).rejects.toMatchObject({ code: "SITE_UNAVAILABLE" });
    const challenge = await f.service.issue(f.actor, f.site.id, {
      method,
      origin: "https://domain-proof.example.test",
    });
    expect(challenge.token.length).toBeGreaterThanOrEqual(43);
    f.setToken(challenge.token);
    await f.service.verify(f.actor, challenge.challengeId);
    expect(
      (
        await db.root.query(
          "SELECT state FROM saas_origin_gates WHERE workspace_id=$1",
          [f.actor.workspaceId],
        )
      ).rows[0].state,
    ).toBe("active");
    const session = await f.visitors.createSession(
      f.site.public_key,
      "https://domain-proof.example.test",
    );
    await expect(
      f.visitors.authenticate(session.token),
    ).resolves.toHaveProperty("visitorId");
    await expect(
      f.service.verify(f.actor, challenge.challengeId),
    ).rejects.toMatchObject({ status: 409, code: "CHALLENGE_USED" });
    await f.service.revoke(
      f.actor,
      f.site.id,
      "https://domain-proof.example.test",
    );
    expect(
      (
        await db.root.query(
          "SELECT state FROM saas_origin_gates WHERE workspace_id=$1",
          [f.actor.workspaceId],
        )
      ).rows[0].state,
    ).toBe("pending");
    await expect(f.visitors.authenticate(session.token)).rejects.toMatchObject({
      status: 401,
    });
  },
);
test("proof mismatch, expiry, replacement and cross-workspace challenge reads never activate a gate", async () => {
  const f = await fixture(),
    other = await fixture();
  const one = await f.service.issue(f.actor, f.site.id, {
    method: "dns",
    origin: "https://domain-proof.example.test",
  });
  f.setToken("wrong proof");
  await expect(
    f.service.verify(f.actor, one.challengeId),
  ).rejects.toMatchObject({ code: "PROOF_MISMATCH" });
  await expect(
    f.service.verify(other.actor, one.challengeId),
  ).rejects.toMatchObject({ status: 404 });
  const two = await f.service.issue(f.actor, f.site.id, {
    method: "dns",
    origin: "https://domain-proof.example.test",
  });
  f.setToken(one.token);
  await expect(
    f.service.verify(f.actor, one.challengeId),
  ).rejects.toMatchObject({ code: "CHALLENGE_REPLACED" });
  // Rebuild this private fixture as an already expired issuance; immutable
  // production challenge fields must not be changed through UPDATE.
  await db.root.query(
    "WITH old AS (DELETE FROM site_domain_challenges WHERE id=$1 RETURNING *) INSERT INTO site_domain_challenges(id,workspace_id,site_id,origin_id,origin,method,token_hash,barrier_at,expires_at,consumed_at,replaced_at) SELECT id,workspace_id,site_id,origin_id,origin,method,token_hash,barrier_at,clock_timestamp()-interval '1 second',NULL,NULL FROM old",
    [two.challengeId],
  );
  f.setToken(two.token);
  await expect(
    f.service.verify(f.actor, two.challengeId),
  ).rejects.toMatchObject({ code: "CHALLENGE_EXPIRED" });
  expect(
    (
      await db.root.query(
        "SELECT state FROM saas_origin_gates WHERE workspace_id=$1",
        [f.actor.workspaceId],
      )
    ).rows[0].state,
  ).toBe("pending");
});
test("Admin downgrade during external DNS proof cannot complete activation", async () => {
  const f = await fixture();
  const admin = (await db.member("admin", f.actor.workspaceId)).actor;
  await db.root.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [
    admin.userId,
  ]);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  let token = "";
  const svc = new DomainChallengeService(
    db.pool,
    {
      readTxt: async () => {
        entered();
        await waiting;
        return [token];
      },
      readFile: async () => {
        throw new Error("unused");
      },
    },
    { hashingKey: db.config.hashingKey },
  );
  const challenge = await svc.issue(admin, f.site.id, {
    method: "dns",
    origin: "https://domain-proof.example.test",
  });
  token = challenge.token;
  const verification = svc.verify(admin, challenge.challengeId);
  await started;
  await new WorkspacesService(db.pool).changeMembership(
    f.actor,
    admin.membershipId,
    { role: "agent" },
  );
  release();
  await expect(verification).rejects.toMatchObject({ status: 403 });
  expect(
    (
      await db.root.query(
        "SELECT state FROM saas_origin_gates WHERE workspace_id=$1",
        [f.actor.workspaceId],
      )
    ).rows[0].state,
  ).toBe("pending");
});
test("domain proof requires a 32-byte key and rejects nonpublic or inexact origins", async () => {
  const f = await fixture();
  expect(
    () =>
      new DomainChallengeService(
        db.pool,
        {
          readTxt: async () => [],
          readFile: async (url) => ({ text: "", url }),
        },
        { hashingKey: "a".repeat(31) },
      ),
  ).toThrow("DOMAIN_PROOF_CONFIG");
  for (const origin of [
    "http://domain-proof.example.test",
    "https://127.0.0.1",
    "https://localhost",
    "https://user:password@domain-proof.example.test",
    "https://domain-proof.example.test/path",
  ]) {
    await expect(
      f.service.issue(f.actor, f.site.id, { method: "dns", origin }),
    ).rejects.toMatchObject({ code: "INVALID_ORIGIN" });
  }
});
