import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import {
  LocalTransferGateLedger,
  enrollLocalTransferGateLedger,
} from "../../../packages/adapters/src/portability/transfer/gate-ledger.js";
import {
  LocalTombstoneStore,
  enrollLocalTombstoneStore,
} from "../../../packages/adapters/src/privacy/tombstones.js";
import type { TransferGateIntent } from "../../../packages/domain/src/ports/transfer-gates.js";

async function fixture() {
  const root = await mkdtemp("/var/tmp/osc-transfer-ledger-");
  const directory = path.join(root, "primary"),
    backupDirectory = path.join(root, "mirror");
  await mkdir(directory, { mode: 0o700 });
  await mkdir(backupDirectory, { mode: 0o700 });
  const options = { directory, backupDirectory, originId: randomUUID() };
  const event: TransferGateIntent = {
    version: 1,
    id: randomUUID(),
    origin_id: options.originId,
    workspace_id: randomUUID(),
    target_workspace_id: randomUUID(),
    gate_id: randomUUID(),
    requested_at: "2026-10-13T00:00:00.000Z",
    action: "prepare",
    export_job_id: null,
    archive_object_id: null,
    archive_hash: null,
    confirmation: null,
  };
  return {
    root,
    options,
    event,
    store: new LocalTransferGateLedger(options),
    enroll: () =>
      enrollLocalTransferGateLedger({
        ...options,
        retainedFrom: "2026-10-01T00:00:00.000Z",
      }),
  };
}

test("transfer evidence has a distinct namespace and cannot enroll silently or become deletion intents", async () => {
  const f = await fixture();
  try {
    await expect(f.store.coverage()).rejects.toThrow();
    const genesis = await f.enroll();
    expect(genesis.head.cursor).toBe("0");
    const receipt = await f.store.appendAndSync(f.event);
    expect(receipt.cursor).toBe("1");
    await expect(
      new LocalTombstoneStore(f.options).coverage(),
    ).rejects.toThrow();
    await expect(f.enroll()).rejects.toThrow();
    const records = [];
    for await (const record of f.store.records({ through: "1" }))
      records.push(record);
    expect(records).toEqual([{ intent: f.event, receipt }]);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("gate receipt repairs one mirror but acknowledged tail loss from both copies fails closed", async () => {
  const f = await fixture();
  try {
    await f.enroll();
    const receipt = await f.store.appendAndSync(f.event);
    const primary = path.join(f.options.directory, "records/1.json"),
      mirror = path.join(f.options.backupDirectory, "records/1.json");
    await rm(mirror);
    expect((await f.store.coverage()).head).toEqual({
      cursor: "1",
      digest: receipt.digest,
    });
    expect(await readFile(mirror)).toEqual(await readFile(primary));
    await rm(primary);
    await rm(mirror);
    await expect(f.store.coverage()).rejects.toThrow();
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("durable retry is exact, aborted writes never report success, and incomplete finalize is rejected", async () => {
  const f = await fixture();
  try {
    await f.enroll();
    const receipt = await f.store.appendAndSync(f.event);
    expect(await f.store.appendAndSync(f.event)).toEqual(receipt);
    await expect(
      f.store.appendAndSync({ ...f.event, target_workspace_id: randomUUID() }),
    ).rejects.toThrow();
    expect(() =>
      f.store.appendAndSync({
        ...f.event,
        id: randomUUID(),
        action: "finalize",
      }),
    ).toThrow();
    const controller = new AbortController();
    controller.abort();
    await expect(
      f.store.appendAndSync(
        { ...f.event, id: randomUUID() },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect((await f.store.coverage()).head.cursor).toBe("1");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("finalization carries an exact replay cut, and historical genesis verification survives append", async () => {
  const f = await fixture();
  try {
    await f.enroll();
    const event = {
      ...f.event,
      id: randomUUID(),
      action: "finalize" as const,
      export_job_id: randomUUID(),
      archive_object_id: randomUUID(),
      archive_hash: "a".repeat(64),
      confirmation: "local_verified" as const,
      replay_through: { cursor: "0", digest: "b".repeat(64) },
    };
    await expect(f.store.appendAndSync(event)).resolves.toHaveProperty(
      "cursor",
      "1",
    );
    const { replay_through, ...missing } = event;
    expect(() => f.store.appendAndSync(missing)).toThrow();
    expect(() =>
      f.store.appendAndSync({
        ...event,
        replay_through: { ...replay_through, cursor: "01" },
      }),
    ).toThrow();
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
  const privacy = await fixture();
  try {
    const genesis = await enrollLocalTombstoneStore({
      ...privacy.options,
      retainedFrom: "2026-10-01T00:00:00.000Z",
    });
    const store = new LocalTombstoneStore(privacy.options);
    await store.appendAndSync({
      version: 1,
      id: randomUUID(),
      origin_id: privacy.options.originId,
      workspace_id: randomUUID(),
      requested_at: new Date().toISOString(),
      subject: { kind: "workspace" },
      command_key_id: randomUUID(),
      deleted_command_hashes: [],
    });
    await store.verifyHead(genesis.head);
    await expect(
      store.verifyHead({ ...genesis.head, digest: "0".repeat(64) }),
    ).rejects.toThrow();
  } finally {
    await rm(privacy.root, { recursive: true, force: true });
  }
});
