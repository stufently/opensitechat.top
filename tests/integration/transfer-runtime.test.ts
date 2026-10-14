import { stopPrivacyOperatorResources } from "../../apps/api/src/cli/privacy-operations.js";
import { buildApp } from "../../apps/api/src/app.js";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Pool } from "pg";
import {
  closeDrainedPools,
  createTransferRuntime,
} from "../../apps/api/src/transfer-runtime.js";
import { enrollLocalTombstoneStore } from "../../packages/adapters/src/privacy/tombstones.js";
import { ProjectTransferGateService } from "../../packages/adapters/src/portability/transfer/gate-service.js";
import {
  enrollLocalTransferGateLedger,
  LocalTransferGateLedger,
} from "../../packages/adapters/src/portability/transfer/gate-ledger.js";
import type { AppConfig } from "../../packages/contracts/src/config.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { attachmentDatabase } from "../portability/helpers/database.js";

const retainedFrom = "2026-10-01T00:00:00.000Z";

type JournalConfig = {
  directory: string;
  backupDirectory: string;
  originId: string;
  ledgerId: string;
  requiredFrom: string;
};

describe("createTransferRuntime", () => {
  it("stays unavailable when the database has no transfer history and no journal config", async () => {
    const db = attachmentDatabase();
    let runtime: Awaited<ReturnType<typeof createTransferRuntime>> | undefined;
    try {
      await db.start();
      runtime = await createTransferRuntime(db.config, db.pool, db.jobs);
      expect(runtime.available()).toBe(false);
      await expect(runtime.ready()).resolves.toBe(true);
    } finally {
      await runtime?.stop();
      await db.stop();
    }
  }, 30_000);

  it("rejects TRANSFER_CONFIGURATION_REQUIRED when a ready gate exists and transferJournal is absent", async () => {
    const db = attachmentDatabase();
    const root = await mkdtemp("/var/tmp/osc-transfer-runtime-");
    await chmod(root, 0o700);
    let runtime: Awaited<ReturnType<typeof createTransferRuntime>> | undefined;
    try {
      await db.start();
      const originId = randomUUID();
      const gateDirs = await mirrorDirectories(root, "gates");
      const enrolled = await enrollLocalTransferGateLedger({
        ...gateDirs,
        originId,
        retainedFrom,
      });
      const { actor } = await db.member();
      const prepared = await new ProjectTransferGateService(
        db.pool,
        db.jobs,
        new LocalTransferGateLedger({ ...gateDirs, originId }),
        {
          originId,
          ledgerId: enrolled.ledger_id,
          requiredFrom: enrolled.retained_from,
        },
      ).prepare(actor, {
        gateId: randomUUID(),
        targetWorkspaceId: randomUUID(),
      });
      expect(prepared.state).toBe("ready");
      await expect(
        createTransferRuntime(db.config, db.pool, db.jobs),
      ).rejects.toThrow("TRANSFER_CONFIGURATION_REQUIRED");
    } finally {
      await runtime?.stop();
      await db.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("replays a deleted ready gate before return and then fences tenant site updates", async () => {
    const db = attachmentDatabase();
    const root = await mkdtemp("/var/tmp/osc-transfer-runtime-");
    await chmod(root, 0o700);
    let runtime: Awaited<ReturnType<typeof createTransferRuntime>> | undefined;
    try {
      await db.start();
      const originId = randomUUID();
      const journals = await enrollPair(root, originId);
      const { actor } = await db.member();
      const gateId = randomUUID();
      await withTenant(db.pool, actor.workspaceId, (tx) =>
        tx.query("INSERT INTO sites (workspace_id, name) VALUES ($1, $2)", [
          actor.workspaceId,
          "Fence",
        ]),
      );
      const prepared = await new ProjectTransferGateService(
        db.pool,
        db.jobs,
        new LocalTransferGateLedger({ ...journals.gateOptions, originId }),
        {
          originId,
          ledgerId: journals.transferJournal.ledgerId,
          requiredFrom: journals.transferJournal.requiredFrom,
        },
      ).prepare(actor, {
        gateId,
        targetWorkspaceId: randomUUID(),
      });
      expect(prepared.state).toBe("ready");
      await db.root.query(
        "DELETE FROM public.portability_transfer_gates WHERE id = $1",
        [gateId],
      );
      const gone = await db.root.query(
        "SELECT count(*)::int AS n FROM public.portability_transfer_gates WHERE id = $1",
        [gateId],
      );
      expect(gone.rows[0]?.n).toBe(0);
      const opened = await withTenant(db.pool, actor.workspaceId, (tx) =>
        tx.query("UPDATE sites SET name = $1 WHERE workspace_id = $2", [
          "Open",
          actor.workspaceId,
        ]),
      );
      expect(opened.rowCount).toBe(1);

      runtime = await createTransferRuntime(
        {
          ...db.config,
          transferJournal: journals.transferJournal,
          privacyJournal: journals.privacyJournal,
          portability: { spoolPath: path.join(root, "spool") },
        },
        db.pool,
        db.jobs,
      );

      const restored = await db.root.query(
        "SELECT state FROM public.portability_transfer_gates WHERE id = $1",
        [gateId],
      );
      // Replay restores PREPARING: drain must be proven anew after DB rollback.
      expect(restored.rows[0]?.state).toBe("preparing");
      await expect(
        withTenant(db.pool, actor.workspaceId, (tx) =>
          tx.query("UPDATE sites SET name = $1 WHERE workspace_id = $2", [
            "Fenced",
            actor.workspaceId,
          ]),
        ),
      ).rejects.toMatchObject({ code: "55000" });
    } finally {
      await runtime?.stop();
      await db.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects a configured transfer ledger id that does not match the enrolled mirror", async () => {
    const db = attachmentDatabase();
    const root = await mkdtemp("/var/tmp/osc-transfer-runtime-");
    await chmod(root, 0o700);
    let runtime: Awaited<ReturnType<typeof createTransferRuntime>> | undefined;
    try {
      await db.start();
      const originId = randomUUID();
      const journals = await enrollPair(root, originId);
      const { actor } = await db.member();
      const prepared = await new ProjectTransferGateService(
        db.pool,
        db.jobs,
        new LocalTransferGateLedger({ ...journals.gateOptions, originId }),
        {
          originId,
          ledgerId: journals.transferJournal.ledgerId,
          requiredFrom: journals.transferJournal.requiredFrom,
        },
      ).prepare(actor, {
        gateId: randomUUID(),
        targetWorkspaceId: randomUUID(),
      });
      expect(prepared.state).toBe("ready");
      const config: AppConfig & { transferJournal: JournalConfig } = {
        ...db.config,
        transferJournal: {
          ...journals.transferJournal,
          ledgerId: randomUUID(),
        },
        privacyJournal: journals.privacyJournal,
        portability: { spoolPath: path.join(root, "spool") },
      };
      await expect(
        createTransferRuntime(config, db.pool, db.jobs),
      ).rejects.toThrow();
    } finally {
      await runtime?.stop();
      await db.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});

async function enrollPair(root: string, originId: string) {
  const gateOptions = await mirrorDirectories(root, "gates");
  const privacyOptions = await mirrorDirectories(root, "privacy");
  const gate = await enrollLocalTransferGateLedger({
    ...gateOptions,
    originId,
    retainedFrom,
  });
  const privacy = await enrollLocalTombstoneStore({
    ...privacyOptions,
    originId,
    retainedFrom,
  });
  const transferJournal: JournalConfig = {
    ...gateOptions,
    originId,
    ledgerId: gate.ledger_id,
    requiredFrom: gate.retained_from,
  };
  const privacyJournal: JournalConfig = {
    ...privacyOptions,
    originId,
    ledgerId: privacy.ledger_id,
    requiredFrom: privacy.retained_from,
  };
  return { gateOptions, transferJournal, privacyJournal };
}

async function mirrorDirectories(root: string, name: string) {
  const directory = path.join(root, name, "primary");
  const backupDirectory = path.join(root, name, "backup");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(backupDirectory, { recursive: true, mode: 0o700 });
  await chmod(path.join(root, name), 0o700);
  await chmod(directory, 0o700);
  await chmod(backupDirectory, 0o700);
  return { directory, backupDirectory };
}

it("buildApp refuses traffic when source gate history has no trusted config", async () => {
  const db = attachmentDatabase();
  const root = await mkdtemp("/var/tmp/osc-transfer-runtime-");
  let app: FastifyInstance | undefined;
  try {
    await db.start();
    const originId = randomUUID();
    const journals = await enrollPair(root, originId);
    const { actor } = await db.member();
    await new ProjectTransferGateService(
      db.pool,
      db.jobs,
      new LocalTransferGateLedger({ ...journals.gateOptions, originId }),
      {
        originId,
        ledgerId: journals.transferJournal.ledgerId,
        requiredFrom: journals.transferJournal.requiredFrom,
      },
    ).prepare(actor, { gateId: randomUUID(), targetWorkspaceId: randomUUID() });
    const config = {
      ...db.config,
      storagePath: path.join(root, "files"),
      portability: { spoolPath: path.join(root, "spool") },
    };
    await expect(
      buildApp(config, new Map(), undefined).then((value) => {
        app = value;
        return "started";
      }),
    ).rejects.toThrow("TRANSFER_CONFIGURATION_REQUIRED");
  } finally {
    await app?.close();
    await db.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it("buildApp composes the distinct source Bearer authority after trusted replay", async () => {
  const db = attachmentDatabase();
  const root = await mkdtemp("/var/tmp/osc-transfer-runtime-");
  let app: FastifyInstance | undefined;
  try {
    await db.start();
    const originId = randomUUID(),
      journals = await enrollPair(root, originId);
    app = await buildApp(
      {
        ...db.config,
        storagePath: path.join(root, "files"),
        portability: { spoolPath: path.join(root, "spool") },
        privacyJournal: journals.privacyJournal,
        transferJournal: journals.transferJournal,
      },
      new Map(),
      undefined,
    );
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/transfer-authority/proof",
    });
    expect(response.statusCode).toBe(401);
    expect(response.headers["cache-control"]).toContain("no-store");
  } finally {
    await app?.close();
    await db.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it("pending timeout nested in a cause retains an actual borrowed pool until work settles", async () => {
  const db = attachmentDatabase();
  let borrowed: Pool | undefined;
  let work: Promise<unknown> | undefined;
  try {
    await db.start();
    borrowed = new Pool({ connectionString: db.config.jobUrl, max: 1 });
    work = borrowed.query("SELECT pg_sleep(0.15)");
    const timeout = new Error("TRANSFER_STOP_TIMEOUT");
    const errors: unknown[] = [
      new AggregateError(
        [new Error("wrapped", { cause: timeout })],
        "stop failed",
      ),
    ];
    expect(await closeDrainedPools([borrowed], errors)).toBe(false);
    expect(borrowed.ending).toBe(false);
    await work;
    expect((await borrowed.query("SELECT 1 AS live")).rows[0].live).toBe(1);
    expect(await closeDrainedPools([borrowed], [])).toBe(true);
    expect(borrowed.ending).toBe(true);
    borrowed = undefined;
  } finally {
    await work;
    await borrowed?.end();
    await db.stop();
  }
}, 30000);

it("a terminal settled stop rejection closes the actual borrowed pool and preserves its error", async () => {
  const db = attachmentDatabase();
  let borrowed: Pool | undefined;
  try {
    await db.start();
    borrowed = new Pool({ connectionString: db.config.jobUrl });
    await borrowed.query("SELECT 1");
    const failure = new Error("RETENTION_STOP_FAILED"),
      errors: unknown[] = [failure];
    expect(await closeDrainedPools([borrowed], errors)).toBe(true);
    expect(borrowed.ending).toBe(true);
    expect(errors).toEqual([failure]);
    borrowed = undefined;
  } finally {
    await borrowed?.end();
    await db.stop();
  }
}, 30000);

it("privacy operator retains its real borrowed pool while stop reports unfinished work", async () => {
  const db = attachmentDatabase();
  let borrowed: Pool | undefined;
  let work: Promise<unknown> | undefined;
  try {
    await db.start();
    borrowed = new Pool({ connectionString: db.config.jobUrl, max: 1 });
    work = borrowed.query("SELECT pg_sleep(0.15)");
    const pending = new Error("PRIVACY_STOP_TIMEOUT");
    await expect(
      stopPrivacyOperatorResources(
        {
          async stop() {
            throw pending;
          },
        },
        { async stop() {} },
        [borrowed],
      ),
    ).rejects.toBe(pending);
    expect(borrowed.ending).toBe(false);
    await work;
    expect((await borrowed.query("SELECT 1 AS live")).rows[0].live).toBe(1);
    await stopPrivacyOperatorResources(
      { async stop() {} },
      { async stop() {} },
      [borrowed],
    );
    expect(borrowed.ending).toBe(true);
    borrowed = undefined;
  } finally {
    await work;
    if (borrowed && !borrowed.ending) await borrowed.end();
    await db.stop();
  }
}, 30000);

it("privacy operator closes drained real pools even when stop has a terminal rejection", async () => {
  const db = attachmentDatabase();
  let borrowed: Pool | undefined;
  try {
    await db.start();
    borrowed = new Pool({ connectionString: db.config.jobUrl });
    await borrowed.query("SELECT 1");
    const failure = new Error("RETENTION_STOP_FAILED");
    await expect(
      stopPrivacyOperatorResources(
        {
          async stop() {
            throw failure;
          },
        },
        { async stop() {} },
        [borrowed],
      ),
    ).rejects.toBe(failure);
    expect(borrowed.ending).toBe(true);
    borrowed = undefined;
  } finally {
    if (borrowed && !borrowed.ending) await borrowed.end();
    await db.stop();
  }
}, 30000);
