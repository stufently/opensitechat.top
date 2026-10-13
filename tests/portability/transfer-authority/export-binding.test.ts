import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { expect, test } from "vitest";
import { attachmentDatabase } from "../helpers/database.js";
import { withTenant } from "../../../packages/db/src/tenant-transaction.js";
import { SelfhostProtocolQuota } from "../../../packages/adapters/src/portability/selfhost-protocol-quota.js";
import { ProjectTransferGateService } from "../../../packages/adapters/src/portability/transfer/gate-service.js";
import {
  LocalTransferGateLedger,
  enrollLocalTransferGateLedger,
} from "../../../packages/adapters/src/portability/transfer/gate-ledger.js";
import {
  LocalTombstoneStore,
  enrollLocalTombstoneStore,
} from "../../../packages/adapters/src/privacy/tombstones.js";

async function fixture() {
  const db = attachmentDatabase();
  await db.start();
  const root = await mkdtemp("/var/tmp/osc-transfer-bind-");
  const originId = randomUUID(),
    requiredFrom = "2026-10-01T00:00:00.000Z";
  const gatePaths = {
    directory: `${root}/gate`,
    backupDirectory: `${root}/gate-mirror`,
    originId,
  };
  const privacyPaths = {
    directory: `${root}/privacy`,
    backupDirectory: `${root}/privacy-mirror`,
    originId,
  };
  for (const directory of [
    gatePaths.directory,
    gatePaths.backupDirectory,
    privacyPaths.directory,
    privacyPaths.backupDirectory,
  ])
    await mkdir(directory, { mode: 0o700 });
  const pins = await enrollLocalTransferGateLedger({
    ...gatePaths,
    retainedFrom: requiredFrom,
  });
  await enrollLocalTombstoneStore({
    ...privacyPaths,
    retainedFrom: requiredFrom,
  });
  const ledger = new LocalTransferGateLedger(gatePaths),
    journal = new LocalTombstoneStore(privacyPaths);
  const service = new ProjectTransferGateService(db.pool, db.jobs, ledger, {
    originId,
    ledgerId: pins.ledger_id,
    requiredFrom,
  });
  const actor = (await db.member()).actor,
    gateId = randomUUID(),
    targetWorkspaceId = randomUUID();
  await withTenant(db.pool, actor.workspaceId, (tx) =>
    tx.query("INSERT INTO sites(workspace_id,name)VALUES($1,'source')", [
      actor.workspaceId,
    ]),
  );
  const request = async (key: string, transfer = true) =>
    withTenant(db.pool, actor.workspaceId, async (tx) => {
      const args = [
        "a".repeat(64),
        "b".repeat(64),
        key,
        actor.membershipId,
        actor.userId,
      ];
      const q = transfer
        ? await tx.query(
            "SELECT transfer_request_export($1::uuid,$2::text,$3::text,$4::uuid,$5::uuid,$6::text) AS id",
            [gateId, ...args],
          )
        : await tx.query(
            "SELECT portability_request_export($1::text,$2::text,$3::uuid,$4::uuid,$5::text,NULL::uuid[],false)AS id",
            args,
          );
      const id = q.rows[0].id as string;
      await new SelfhostProtocolQuota().reserveTemporaryUpTo(tx, {
        jobId: id,
        kind: "export",
        archiveHash: null,
        maximumBytes: "1048576",
      });
      return id;
    });
  const claim = () => db.jobs.query("SELECT * FROM claim_portability_job()");
  const pin = async (jobId: string, fence: number, gate: string | null) => {
    const c = await journal.coverage();
    return withTenant(db.jobs, actor.workspaceId, (tx) =>
      tx.query(
        "SELECT portability_export_pin_source($1::uuid,$2::integer,$3::uuid,$4::uuid,$5::timestamptz,$6::numeric,$7::text,$8::uuid)",
        [
          jobId,
          fence,
          originId,
          c.ledger_id,
          requiredFrom,
          c.head.cursor,
          c.head.digest,
          gate,
        ],
      ),
    );
  };
  return {
    db,
    actor,
    gateId,
    targetWorkspaceId,
    service,
    ledger,
    journal,
    request,
    claim,
    pin,
    prepare: () => service.prepare(actor, { gateId, targetWorkspaceId }),
    async close() {
      try {
        await db.stop();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

test("transfer creates a distinct export and cannot relabel an ordinary idempotent export", async () => {
  const f = await fixture();
  try {
    const ordinaryKey = randomUUID(),
      ordinary = await f.request(ordinaryKey, false);
    await f.prepare();
    await expect(f.request(ordinaryKey)).rejects.toMatchObject({
      code: "23505",
    });
    const key = randomUUID(),
      job = await f.request(key);
    expect(job).not.toBe(ordinary);
    expect(await f.request(key)).toBe(job);
    const row = (
      await f.db.root.query(
        "SELECT requested_transfer_gate_id FROM portability_jobs WHERE id=$1",
        [job],
      )
    ).rows[0];
    expect(row.requested_transfer_gate_id).toBe(f.gateId);
    await expect(
      withTenant(f.db.pool, f.actor.workspaceId, (tx) =>
        tx.query(
          "UPDATE portability_jobs SET requested_transfer_gate_id=NULL WHERE id=$1",
          [job],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  } finally {
    await f.close();
  }
}, 30000);

test("unacknowledged export binding cannot be claimed or captured; durable binding pins exact source gate", async () => {
  const f = await fixture();
  try {
    await f.prepare();
    const job = await f.request(randomUUID());
    expect((await f.claim()).rows).toHaveLength(0);
    await f.service.bindExport({
      workspaceId: f.actor.workspaceId,
      gateId: f.gateId,
      jobId: job,
    });
    expect((await f.ledger.coverage()).head.cursor).toBe("2");
    const claimed = (await f.claim()).rows;
    expect(claimed).toHaveLength(1);
    expect(claimed[0].id).toBe(job);
    await expect(f.pin(job, claimed[0].fence, null)).rejects.toMatchObject({
      code: "42501",
    });
    await expect(
      f.pin(job, claimed[0].fence, randomUUID()),
    ).rejects.toMatchObject({ code: "42501" });
    await f.pin(job, claimed[0].fence, f.gateId);
    expect(
      (
        await f.db.root.query(
          "SELECT source_gate_id FROM portability_jobs WHERE id=$1",
          [job],
        )
      ).rows[0].source_gate_id,
    ).toBe(f.gateId);
    await f.service.bindExport({
      workspaceId: f.actor.workspaceId,
      gateId: f.gateId,
      jobId: job,
    });
    expect((await f.ledger.coverage()).head.cursor).toBe("2");
  } finally {
    await f.close();
  }
}, 30000);

test("gate binding rejects foreign workspace and an unrelated existing export job", async () => {
  const f = await fixture();
  try {
    const ordinary = await f.request(randomUUID(), false);
    await f.prepare();
    const job = await f.request(randomUUID());
    await expect(
      f.service.bindExport({
        workspaceId: f.actor.workspaceId,
        gateId: f.gateId,
        jobId: ordinary,
      }),
    ).rejects.toThrow();
    const foreign = (await f.db.member()).actor;
    await expect(
      f.service.bindExport({
        workspaceId: foreign.workspaceId,
        gateId: f.gateId,
        jobId: job,
      }),
    ).rejects.toThrow();
    expect((await f.ledger.coverage()).head.cursor).toBe("1");
  } finally {
    await f.close();
  }
}, 30000);
