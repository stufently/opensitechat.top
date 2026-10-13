import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { attachmentDatabase } from "../helpers/database.js";
import { withTenant } from "../../../packages/db/src/tenant-transaction.js";
import {
  LocalTransferGateLedger,
  enrollLocalTransferGateLedger,
} from "../../../packages/adapters/src/portability/transfer/gate-ledger.js";
import { ProjectTransferGateService } from "../../../packages/adapters/src/portability/transfer/gate-service.js";

async function fixture() {
  const db = attachmentDatabase();
  await db.start();
  const root = await mkdtemp("/var/tmp/osc-transfer-replay-");
  const options = {
    directory: path.join(root, "a"),
    backupDirectory: path.join(root, "b"),
    originId: randomUUID(),
  };
  await mkdir(options.directory, { mode: 0o700 });
  await mkdir(options.backupDirectory, { mode: 0o700 });
  const pins = await enrollLocalTransferGateLedger({
    ...options,
    retainedFrom: "2026-10-01T00:00:00.000Z",
  });
  const ledger = new LocalTransferGateLedger(options);
  const config = {
    originId: options.originId,
    ledgerId: pins.ledger_id,
    requiredFrom: pins.retained_from,
  };
  return {
    db,
    ledger,
    config,
    service: new ProjectTransferGateService(db.pool, db.jobs, ledger, config),
    async close() {
      try {
        await db.stop();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

test("independent durable prepare survives a regressed source gate row and restores the real write fence", async () => {
  const f = await fixture();
  try {
    const actor = (await f.db.member()).actor,
      gateId = randomUUID(),
      targetWorkspaceId = randomUUID();
    const site = (
      await withTenant(f.db.pool, actor.workspaceId, (tx) =>
        tx.query(
          "INSERT INTO sites(workspace_id,name)VALUES($1,'retained')RETURNING id",
          [actor.workspaceId],
        ),
      )
    ).rows[0].id;
    expect(
      await f.service.prepare(actor, { gateId, targetWorkspaceId }),
    ).toMatchObject({ state: "ready" });
    expect((await f.ledger.coverage()).head.cursor).toBe("1");
    await f.db.root.query(
      "DELETE FROM portability_transfer_gates WHERE id=$1",
      [gateId],
    );
    await expect(f.service.replay()).resolves.toMatchObject({ records: 1 });
    await expect(
      withTenant(f.db.pool, actor.workspaceId, (tx) =>
        tx.query("UPDATE sites SET name='must refuse' WHERE id=$1", [site]),
      ),
    ).rejects.toMatchObject({ code: "55000" });
    expect(
      (await f.db.root.query("SELECT name FROM sites WHERE id=$1", [site]))
        .rows[0].name,
    ).toBe("retained");
    expect(
      await f.service.prepare(actor, { gateId, targetWorkspaceId }),
    ).toMatchObject({ state: "ready" });
    expect((await f.ledger.coverage()).head.cursor).toBe("1");
  } finally {
    await f.close();
  }
}, 30000);

test("wrong independent origin or ledger cannot replay even a structurally valid gate record", async () => {
  const f = await fixture();
  try {
    const actor = (await f.db.member()).actor,
      gateId = randomUUID();
    await f.service.prepare(actor, { gateId, targetWorkspaceId: randomUUID() });
    await f.db.root.query(
      "DELETE FROM portability_transfer_gates WHERE id=$1",
      [gateId],
    );
    const forged = new ProjectTransferGateService(
      f.db.pool,
      f.db.jobs,
      f.ledger,
      { ...f.config, ledgerId: randomUUID() },
    );
    await expect(forged.replay()).rejects.toThrow();
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int n FROM portability_transfer_gates",
        )
      ).rows[0].n,
    ).toBe(0);
  } finally {
    await f.close();
  }
}, 30000);

test("ordinary tenant cannot apply independent evidence or declare a gate ready", async () => {
  const f = await fixture();
  try {
    const actor = (await f.db.member()).actor,
      gateId = randomUUID();
    await f.service.prepare(actor, { gateId, targetWorkspaceId: randomUUID() });
    await expect(
      withTenant(f.db.pool, actor.workspaceId, (tx) =>
        tx.query("SELECT transfer_gate_ready($1::uuid)", [gateId]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      withTenant(f.db.pool, actor.workspaceId, (tx) =>
        tx.query("SELECT transfer_apply_evidence('{}'::jsonb,'{}'::jsonb)"),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  } finally {
    await f.close();
  }
}, 30000);
