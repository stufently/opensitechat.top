import { expect, test } from "vitest";
import { withEnrolledTransfer } from "../helpers/enrolled-transfer-fixture.js";
import { ProjectTransferCancellation } from "../../../packages/adapters/src/portability/transfer/cancellation.js";
import { ProjectTransferGateService } from "../../../packages/adapters/src/portability/transfer/gate-service.js";
import { withTenant } from "../../../packages/db/src/tenant-transaction.js";

test("current Owner cancels durably, revokes authority and replay preserves reopening without deleting source", async () => {
  await withEnrolledTransfer(async (f) => {
    const service = new ProjectTransferCancellation(
      f.db.pool,
      f.db.jobs,
      f.db.auth,
      f.gates,
    );
    const input = { workspaceId: f.actor.workspaceId, gateId: f.gateId };
    const mutate = () =>
      withTenant(f.db.pool, input.workspaceId, (tx) =>
        tx.query(
          "UPDATE sites SET name=name||' resumed' WHERE workspace_id=$1",
          [input.workspaceId],
        ),
      );
    await expect(mutate()).rejects.toMatchObject({ code: "55000" });
    const before = await f.gateLedger.coverage();
    expect(await service.cancel(f.owner, input)).toEqual({ state: "canceled" });
    await expect(mutate()).resolves.toBeDefined();
    await expect(f.read.proof(f.issued.credential)).rejects.toBeInstanceOf(
      Error,
    );
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int n FROM messages WHERE workspace_id=$1",
          [input.workspaceId],
        )
      ).rows[0].n,
    ).toBeGreaterThan(0);
    const after = await f.gateLedger.coverage();
    expect(BigInt(after.head.cursor)).toBe(BigInt(before.head.cursor) + 1n);
    expect(await service.cancel(f.owner, input)).toEqual({ state: "canceled" });
    expect((await f.gateLedger.coverage()).head).toEqual(after.head);
    await f.db.root.query(
      "UPDATE portability_transfer_gates SET state='ready',cancel_intent=NULL,cancel_receipt=NULL WHERE id=$1",
      [f.gateId],
    );
    await expect(mutate()).rejects.toMatchObject({ code: "55000" });
    await f.gates.replay();
    await expect(mutate()).resolves.toBeDefined();
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM portability_transfer_gates WHERE id=$1",
          [f.gateId],
        )
      ).rows[0].state,
    ).toBe("canceled");
  });
});

test("stale source MFA cannot append cancellation or reopen source", async () => {
  await withEnrolledTransfer(async (f) => {
    const service = new ProjectTransferCancellation(
      f.db.pool,
      f.db.jobs,
      f.db.auth,
      f.gates,
    );
    const before = await f.gateLedger.coverage();
    await f.db.auth.query(
      "UPDATE auth_factor_session_proofs SET verified_at=now()-interval '10 minutes' WHERE session_id=$1",
      [f.owner.sessionId],
    );
    await expect(
      service.cancel(f.owner, {
        workspaceId: f.actor.workspaceId,
        gateId: f.gateId,
      }),
    ).rejects.toMatchObject({ code: "FRESH_MFA_REQUIRED" });
    expect((await f.gateLedger.coverage()).head).toEqual(before.head);
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM portability_transfer_gates WHERE id=$1",
          [f.gateId],
        )
      ).rows[0].state,
    ).toBe("ready");
  });
});

test("failed durable append keeps source fenced and proof unavailable until Owner retries", async () => {
  await withEnrolledTransfer(async (f) => {
    const blockedLedger = {
      coverage: () => f.gateLedger.coverage(),
      records: (input: any) => f.gateLedger.records(input),
      async appendAndSync() {
        throw new Error("fixture append unavailable");
      },
    };
    const gates = new ProjectTransferGateService(
      f.db.pool,
      f.db.jobs,
      blockedLedger,
      f.gates.options,
    );
    const service = new ProjectTransferCancellation(
      f.db.pool,
      f.db.jobs,
      f.db.auth,
      gates,
    );
    const input = { workspaceId: f.actor.workspaceId, gateId: f.gateId };
    const before = await f.gateLedger.coverage();
    await expect(service.cancel(f.owner, input)).rejects.toMatchObject({
      code: "TRANSFER_UNAVAILABLE",
    });
    expect((await f.gateLedger.coverage()).head).toEqual(before.head);
    await expect(f.read.proof(f.issued.credential)).rejects.toBeInstanceOf(
      Error,
    );
    await expect(
      withTenant(f.db.pool, input.workspaceId, (tx) =>
        tx.query(
          "UPDATE sites SET name=name||' blocked' WHERE workspace_id=$1",
          [input.workspaceId],
        ),
      ),
    ).rejects.toMatchObject({ code: "55000" });
    const live = new ProjectTransferCancellation(
      f.db.pool,
      f.db.jobs,
      f.db.auth,
      f.gates,
    );
    expect(await live.cancel(f.owner, input)).toEqual({ state: "canceled" });
  });
});

test("explicit Owner-attested finalization cannot be reversed by cancellation", async () => {
  await withEnrolledTransfer(async (f) => {
    const proof = await f.read.proof(f.issued.credential);
    await f.read.attestTargetImported(f.owner, {
      workspaceId: f.actor.workspaceId,
      gateId: f.gateId,
      artifactId: f.artifactId,
      archiveObjectId: f.objectId,
      archiveHash: f.hash,
      targetWorkspaceId: f.targetWorkspaceId,
      replayedThrough: proof.through,
    });
    const before = await f.gateLedger.coverage();
    const service = new ProjectTransferCancellation(
      f.db.pool,
      f.db.jobs,
      f.db.auth,
      f.gates,
    );
    await expect(
      service.cancel(f.owner, {
        workspaceId: f.actor.workspaceId,
        gateId: f.gateId,
      }),
    ).rejects.toBeInstanceOf(Error);
    expect((await f.gateLedger.coverage()).head).toEqual(before.head);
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
          "SELECT count(*)::int n FROM messages WHERE workspace_id=$1",
          [f.actor.workspaceId],
        )
      ).rows[0].n,
    ).toBeGreaterThan(0);
  });
});
