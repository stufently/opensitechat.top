import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { expect, test } from "vitest";
import { withPublishedTransfer } from "../helpers/project-transfer-fixture.js";
import { ProjectTransferReadAuthority } from "../../../packages/adapters/src/portability/transfer/read-authority.js";
import { registerTransferReadAuthority } from "../../../apps/api/src/routes/transfer-authority.js";
async function principal(f: any) {
  const sessionId = randomUUID(),
    factorId = randomUUID();
  await f.db.auth.query(
    'UPDATE "user" SET "twoFactorEnabled"=true WHERE id=$1',
    [f.actor.userId],
  );
  await f.db.auth.query(
    'INSERT INTO "twoFactor"(id,secret,"backupCodes","userId",verified)VALUES($1,$2,$3,$4,true)',
    [factorId, "fixture-transfer-factor", "[]", f.actor.userId],
  );
  await f.db.auth.query(
    `INSERT INTO session(id,"expiresAt",token,"userId")VALUES($1,now()+interval '1 hour',$2,$3)`,
    [sessionId, randomUUID(), f.actor.userId],
  );
  await f.db.auth.query(
    "INSERT INTO auth_factor_session_proofs(session_id,user_id,factor_id,factor_fingerprint)VALUES($1,$2,$3,encode(digest($4::text,'sha256'),'hex'))",
    [sessionId, f.actor.userId, factorId, "fixture-transfer-factor"],
  );
  return { userId: f.actor.userId, sessionId };
}
function scope(f: any) {
  return {
    workspaceId: f.actor.workspaceId,
    gateId: f.gateId,
    artifactId: f.artifactId,
    archiveObjectId: f.objectId,
    archiveHash: f.hash,
    targetWorkspaceId: f.targetWorkspaceId,
  };
}
function source(f: any) {
  return new ProjectTransferReadAuthority(
    f.db.jobs,
    f.db.auth,
    f.gates,
    f.journal,
    {
      originId: f.enrollment.originId,
      ledgerId: f.ledgerId,
      requiredFrom: f.enrollment.requiredFrom,
      gateLedgerId: f.enrollment.gateLedgerId,
      gateRequiredFrom: f.enrollment.gateRequiredFrom,
      hashingKey: f.db.config.hashingKey,
    },
  );
}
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
test("real source HTTP read authority enforces freshMFA credential, own-workspace stream, revocation and current source cut", async () => {
  await withPublishedTransfer(async (f) => {
    const owner = await principal(f),
      service = source(f),
      app = Fastify({ logger: false });
    registerTransferReadAuthority(app, service);
    try {
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      await expect(
        service.issue({ ...owner, userId: randomUUID() }, scope(f)),
      ).rejects.toMatchObject({ code: "FRESH_MFA_REQUIRED" });
      const own = intent(f);
      await f.journal.appendAndSync(own);
      const issued = await service.issue(owner, scope(f));
      const headers = {
        authorization: `Bearer ${issued.credential}`,
        "content-type": "application/json",
      };
      const missing = await fetch(`${address}/api/v1/transfer-authority/proof`);
      expect(missing.status).toBe(401);
      const response = await fetch(
        `${address}/api/v1/transfer-authority/proof`,
        { headers },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      const proof = await response.json();
      expect(proof.sourceWorkspaceId).toBe(f.actor.workspaceId);
      const other = (await f.db.member()).actor;
      await f.journal.appendAndSync(intent(f, other.workspaceId));
      const current = await fetch(
        `${address}/api/v1/transfer-authority/current`,
        { method: "POST", headers, body: JSON.stringify(proof) },
      );
      expect(current.status).toBe(204);
      const stream = await fetch(
        `${address}/api/v1/transfer-authority/records`,
        { method: "POST", headers, body: JSON.stringify(proof) },
      );
      expect(stream.status).toBe(200);
      const lines = (await stream.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(lines[0]).toEqual({ kind: "proof", proof });
      expect(
        lines
          .filter((row) => row.kind === "record")
          .map((row) => row.record.intent.id),
      ).toEqual([own.id]);
      expect(lines.at(-1)).toMatchObject({ kind: "end", count: 1 });
      const wrong = await fetch(
        `${address}/api/v1/transfer-authority/current`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ ...proof, targetWorkspaceId: randomUUID() }),
        },
      );
      expect(wrong.status).toBeGreaterThanOrEqual(400);
      await f.journal.appendAndSync(intent(f));
      const stale = await fetch(
        `${address}/api/v1/transfer-authority/current`,
        { method: "POST", headers, body: JSON.stringify(proof) },
      );
      expect(stale.status).toBe(409);
      await service.revoke(owner, {
        workspaceId: f.actor.workspaceId,
        gateId: f.gateId,
      });
      const revoked = await fetch(
        `${address}/api/v1/transfer-authority/proof`,
        { headers },
      );
      expect(revoked.status).toBe(401);
      expect(
        (
          await f.db.root.query(
            "SELECT state FROM portability_transfer_gates WHERE id=$1",
            [f.gateId],
          )
        ).rows[0].state,
      ).toBe("ready");
    } finally {
      await app.close();
    }
  });
}, 120000);
test("remote source finalization is an explicit freshOwner attestation bound to actual source artifact and replay cut", async () => {
  await withPublishedTransfer(async (f) => {
    const owner = await principal(f),
      service = source(f),
      issued = await service.issue(owner, scope(f));
    const proof = await service.proof(issued.credential);
    await expect(
      service.attestTargetImported(owner, {
        ...scope(f),
        targetWorkspaceId: randomUUID(),
        replayedThrough: proof.through,
      }),
    ).rejects.toThrow();
    await expect(
      service.attestTargetImported(owner, {
        ...scope(f),
        replayedThrough: {
          cursor: proof.through.cursor,
          digest: "0".repeat(64),
        },
      }),
    ).rejects.toThrow();
    expect(
      (
        await f.db.root.query("SELECT lifecycle FROM workspaces WHERE id=$1", [
          f.actor.workspaceId,
        ])
      ).rows[0].lifecycle,
    ).toBe("active");
    await service.attestTargetImported(owner, {
      ...scope(f),
      replayedThrough: proof.through,
    });
    expect(
      (
        await f.db.root.query("SELECT lifecycle FROM workspaces WHERE id=$1", [
          f.actor.workspaceId,
        ])
      ).rows[0].lifecycle,
    ).toBe("transferred");
    expect(
      (
        await f.db.root.query(
          "SELECT final_confirmation FROM portability_transfer_gates WHERE id=$1",
          [f.gateId],
        )
      ).rows[0].final_confirmation,
    ).toBe("owner_attested_remote");
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int n FROM messages WHERE workspace_id=$1",
          [f.actor.workspaceId],
        )
      ).rows[0].n,
    ).toBeGreaterThan(0);
  });
}, 120000);
