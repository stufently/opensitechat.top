import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { withPublishedTransfer } from "../helpers/project-transfer-fixture.js";
import { LocalProjectMigrationAuthority } from "../../../packages/adapters/src/portability/transfer/local-authority.js";
import { withTenant } from "../../../packages/db/src/tenant-transaction.js";
const issueSql =
  "SELECT transfer_credential_issue($1,$2,$3,$4,$5,$6,$7,$8,$9) AS value";
test("source read credential is exact-scoped, rotated/revoked, max24h and never ordinary tenant accessible", async () => {
  await withPublishedTransfer(async (f) => {
    const id = randomUUID(),
      hash = "a".repeat(64);
    const args = [
      f.gateId,
      f.artifactId,
      f.objectId,
      f.hash,
      f.targetWorkspaceId,
      f.actor.membershipId,
      f.actor.userId,
      id,
      hash,
    ];
    const issue = await withTenant(f.db.jobs, f.actor.workspaceId, (tx) =>
      tx.query(issueSql, args),
    );
    expect(issue.rows[0]!.value.id).toBe(id);
    const resolve = () =>
      f.db.jobs.query("SELECT transfer_credential_resolve($1,$2) AS value", [
        id,
        hash,
      ]);
    const context = (
      await withTenant(f.db.jobs, f.targetWorkspaceId, async (tx) => {
        await tx.query("SELECT transfer_credential_resolve($1,$2)", [id, hash]);
        return tx.query("SELECT current_setting('app.workspace_id') AS id");
      })
    ).rows[0]!.id;
    expect(context).toBe(f.targetWorkspaceId);
    expect((await resolve()).rows[0]!.value).toMatchObject({
      workspace_id: f.actor.workspaceId,
      gate_id: f.gateId,
      artifact_id: f.artifactId,
      archive_object_id: f.objectId,
      archive_hash: f.hash,
      target_workspace_id: f.targetWorkspaceId,
    });
    expect(
      (
        await f.db.root.query(
          "SELECT expires_at-created_at <= interval '24 hours' AS bounded FROM portability_transfer_credentials WHERE id=$1",
          [id],
        )
      ).rows[0].bounded,
    ).toBe(true);
    await expect(
      f.db.jobs.query("SELECT transfer_credential_resolve($1,$2)", [
        id,
        "b".repeat(64),
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      withTenant(f.db.pool, f.actor.workspaceId, (tx) =>
        tx.query(issueSql, args),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      withTenant(f.db.pool, f.actor.workspaceId, (tx) =>
        tx.query("SELECT * FROM portability_transfer_credentials"),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    const other = (await f.db.member()).actor;
    await expect(
      withTenant(f.db.jobs, other.workspaceId, (tx) =>
        tx.query(issueSql, [
          ...args.slice(0, 5),
          other.membershipId,
          other.userId,
          randomUUID(),
          hash,
        ]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    const replacement = randomUUID();
    await withTenant(f.db.jobs, f.actor.workspaceId, (tx) =>
      tx.query(issueSql, [...args.slice(0, 7), replacement, hash]),
    );
    await expect(resolve()).rejects.toMatchObject({ code: "42501" });
    await f.db.root.query(
      "UPDATE portability_transfer_credentials SET created_at=clock_timestamp()-interval '1 day',expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [replacement],
    );
    await expect(
      f.db.jobs.query("SELECT transfer_credential_resolve($1,$2)", [
        replacement,
        hash,
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    const last = randomUUID();
    await withTenant(f.db.jobs, f.actor.workspaceId, (tx) =>
      tx.query(issueSql, [...args.slice(0, 7), last, hash]),
    );
    await withTenant(f.db.jobs, f.actor.workspaceId, (tx) =>
      tx.query("SELECT transfer_credential_revoke($1,$2,$3)", [
        f.gateId,
        f.actor.membershipId,
        f.actor.userId,
      ]),
    );
    await expect(
      f.db.jobs.query("SELECT transfer_credential_resolve($1,$2)", [
        last,
        hash,
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM portability_transfer_gates WHERE id=$1",
          [f.gateId],
        )
      ).rows[0].state,
    ).toBe("ready");
  });
}, 120000);
test("target encrypted enrollment stays job-only, target-bound and is purged at actual workspace privacy barrier", async () => {
  await withPublishedTransfer(async (f) => {
    const binding = await new LocalProjectMigrationAuthority(
      f.db.jobs,
      f.journal,
      f.gateLedger,
      f.enrollment,
    ).acquire({
      targetWorkspaceId: f.targetWorkspaceId,
      archiveObjectId: f.objectId,
      archiveHash: f.hash,
    });
    const id = randomUUID(),
      config = {
        sourceUrl: "https://source.example",
        credentialCiphertext: "fixture-encrypted-not-a-secret",
        proof: binding.proof,
      };
    await binding.close();
    await withTenant(f.db.pool, f.targetWorkspaceId, (tx) =>
      tx.query("SELECT transfer_enrollment_store($1,$2,$3,$4)", [
        id,
        f.target.membershipId,
        f.target.userId,
        config,
      ]),
    );
    expect(
      (
        await withTenant(f.db.jobs, f.targetWorkspaceId, (tx) =>
          tx.query("SELECT transfer_enrollment_read($1) AS value", [id]),
        )
      ).rows[0]!.value,
    ).toEqual(config);
    await expect(
      withTenant(f.db.pool, f.targetWorkspaceId, (tx) =>
        tx.query("SELECT transfer_enrollment_read($1)", [id]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      withTenant(f.db.jobs, f.actor.workspaceId, (tx) =>
        tx.query("SELECT transfer_enrollment_read($1)", [id]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      withTenant(f.db.pool, f.targetWorkspaceId, (tx) =>
        tx.query("SELECT transfer_enrollment_store($1,$2,$3,$4)", [
          id,
          f.target.membershipId,
          f.target.userId,
          { ...config, proof: { ...config.proof, sourceGateId: randomUUID() } },
        ]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    const { PrivacyService } = await import(
      "../../../packages/domain/src/privacy/deletion.js"
    );
    const privacy = new PrivacyService(f.db.pool, f.storage, f.journal, {
      hashingKey: f.db.config.hashingKey,
    });
    try {
      await privacy.requestDeletion(
        { ...f.target, kind: "member", role: "owner" },
        { kind: "workspace" },
      );
      expect(
        (
          await f.db.root.query(
            "SELECT count(*)::int n FROM portability_transfer_enrollments WHERE workspace_id=$1",
            [f.targetWorkspaceId],
          )
        ).rows[0].n,
      ).toBe(0);
    } finally {
      await privacy.stop();
    }
  });
}, 120000);

test("enrollment storage codec rejects malformed cursor and preserves supported Gregorian year zero", async () => {
  await withPublishedTransfer(async (f) => {
    const binding = await new LocalProjectMigrationAuthority(
      f.db.jobs,
      f.journal,
      f.gateLedger,
      f.enrollment,
    ).acquire({
      targetWorkspaceId: f.targetWorkspaceId,
      archiveObjectId: f.objectId,
      archiveHash: f.hash,
    });
    const proof = binding.proof;
    await binding.close();
    const id = randomUUID();
    const store = (p: unknown) =>
      withTenant(f.db.pool, f.targetWorkspaceId, (tx) =>
        tx.query("SELECT transfer_enrollment_store($1,$2,$3,$4)", [
          id,
          f.target.membershipId,
          f.target.userId,
          {
            sourceUrl: "https://source.example",
            credentialCiphertext: "fixture-encrypted-codec-only",
            proof: p,
          },
        ]),
      );
    await expect(
      store({ ...proof, through: { ...proof.through, cursor: "-1" } }),
    ).rejects.toMatchObject({ code: "42501" });
    // Storage codec only; enrollment orchestration separately obtains and verifies actual HTTPS proof.
    const ancient = { ...proof, requiredFrom: "0000-02-29T00:00:00.000000Z" };
    await store(ancient);
    expect(
      (
        await withTenant(f.db.jobs, f.targetWorkspaceId, (tx) =>
          tx.query("SELECT transfer_enrollment_read($1) AS value", [id]),
        )
      ).rows[0]!.value.proof.requiredFrom,
    ).toBe(ancient.requiredFrom);
  });
}, 120000);
