import { expect, test } from "vitest";
import { setup } from "./activation-fixture.js";
import {
  withImportValidation,
  withTenant,
  quota,
  expectSqlState,
} from "./fixture.js";

async function staged(
  db: Parameters<typeof setup>[0],
  services: Parameters<typeof setup>[1],
) {
  const f = await setup(db, services);
  await f.admit();
  const payload = {
    id: f.proof.sourceWorkspaceId,
    name: "Imported workspace",
    retention_days: 365,
    pending_retention_days: null,
    retention_delete_after: null,
    created_at: f.proof.snapshotAt,
    updated_at: f.proof.snapshotAt,
  };
  await f.worker((tx) =>
    tx.query("SELECT public.portability_import_stage($1,$2,$3,$4,$5)", [
      f.job,
      f.fence,
      "workspace",
      "0",
      JSON.stringify(payload),
    ]),
  );
  await f.worker((tx) =>
    tx.query("SELECT public.portability_import_finish_stage($1,$2,$3)", [
      f.job,
      f.fence,
      f.upload.ref.sha256,
    ]),
  );
  const sealed = await f.worker((tx) =>
    tx.query(
      "SELECT public.portability_import_seal($1::uuid,$2::integer,$3::text) AS nonce",
      [f.job, f.fence, f.upload.ref.sha256],
    ),
  );
  const nonce = String(sealed.rows[0].nonce);
  const reservation = (
    await db.root.query(
      "SELECT quota_reservation_id FROM portability_jobs WHERE id=$1",
      [f.job],
    )
  ).rows[0].quota_reservation_id as string;
  const activate = (
    tx: import("../../../packages/db/src/tenant-transaction.js").TenantTx,
    n = nonce,
  ) =>
    tx.query(
      "SELECT public.portability_import_activate($1::uuid,$2::integer,$3::uuid,$4::uuid,$5::text) AS bytes",
      [f.job, f.fence, n, f.actor.membershipId, f.actor.userId],
    );
  return { ...f, nonce, reservation, activate };
}

test("activation preserves target memberships and commits real quota atomically", async () => {
  await withImportValidation(async (db, services) => {
    const f = await staged(db, services);
    await withTenant(db.pool, f.actor.workspaceId, async (tx) => {
      const r = await f.activate(tx);
      expect(r.rows[0].bytes).toBe("0");
      await quota.commit(tx, {
        reservationId: f.reservation,
        jobId: f.job,
        actualBytes: "0",
      });
    });
    expect(
      (
        await db.root.query(
          "SELECT lifecycle,name FROM workspaces WHERE id=$1",
          [f.actor.workspaceId],
        )
      ).rows[0],
    ).toEqual({ lifecycle: "active", name: "Imported workspace" });
    expect(
      (
        await db.root.query(
          "SELECT id FROM memberships WHERE workspace_id=$1 AND state='active'",
          [f.actor.workspaceId],
        )
      ).rows
        .map((x) => x.id)
        .sort(),
    ).toEqual([f.actor.membershipId, f.admin.membershipId].sort());
    expect(
      (
        await db.root.query(
          "SELECT state,phase FROM portability_jobs WHERE id=$1",
          [f.job],
        )
      ).rows[0],
    ).toEqual({ state: "completed", phase: "done" });
  });
});

test("direct tenant cannot seal and COMMIT without quota rolls business and lifecycle back", async () => {
  await withImportValidation(async (db, services) => {
    const f = await staged(db, services);
    await expectSqlState(
      () =>
        withTenant(db.pool, f.actor.workspaceId, (tx) =>
          tx.query(
            "SELECT public.portability_import_seal($1::uuid,$2::integer,$3::text)",
            [f.job, f.fence, f.upload.ref.sha256],
          ),
        ),
      "42501",
    );
    await expectSqlState(
      () => withTenant(db.pool, f.actor.workspaceId, (tx) => f.activate(tx)),
      "42501",
    );
    const w = (
      await db.root.query("SELECT lifecycle,name FROM workspaces WHERE id=$1", [
        f.actor.workspaceId,
      ])
    ).rows[0];
    expect(w.lifecycle).toBe("importing");
    expect(w.name).not.toBe("Imported workspace");
    expect(
      (
        await db.root.query("SELECT state FROM portability_jobs WHERE id=$1", [
          f.job,
        ])
      ).rows[0].state,
    ).toBe("running");
    await withTenant(db.pool, f.actor.workspaceId, async (tx) => {
      await f.activate(tx);
      await quota.commit(tx, {
        reservationId: f.reservation,
        jobId: f.job,
        actualBytes: "0",
      });
    });
  });
});

test("wrong nonce and removed requester cannot activate", async () => {
  await withImportValidation(async (db, services) => {
    const f = await staged(db, services);
    await expectSqlState(
      () =>
        withTenant(db.pool, f.actor.workspaceId, (tx) =>
          f.activate(tx, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
        ),
      "42501",
    );
    await db.root.query(
      "UPDATE memberships SET state='suspended' WHERE id=$1",
      [f.actor.membershipId],
    );
    await expectSqlState(
      () => withTenant(db.pool, f.actor.workspaceId, (tx) => f.activate(tx)),
      "42501",
    );
    expect(
      (
        await db.root.query("SELECT lifecycle FROM workspaces WHERE id=$1", [
          f.actor.workspaceId,
        ])
      ).rows[0].lifecycle,
    ).toBe("importing");
  });
});
