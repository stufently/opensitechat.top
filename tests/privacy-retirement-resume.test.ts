import { afterEach, expect, test } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  enrollLocalTombstoneStore,
  LocalTombstoneStore,
} from "../packages/adapters/src/privacy/tombstones.js";
import {
  acquireMigrationRetirement,
  type OwnedJournalView,
} from "../scripts/operations/privacy-operations.js";
import {
  OwnedProcessRuntime,
  type Installation,
} from "../scripts/operations/runtime.js";

const kept = "2020-01-01T00:00:00.000Z";
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

function installation(project: string): Installation {
  return {
    schema_version: 1,
    installation_id: randomUUID(),
    project,
    image: `opensitechat@sha256:${"ab".repeat(32)}`,
    public_url: "https://ops.example",
    storage: "local",
    created_at: new Date().toISOString(),
  };
}

async function fixture(project: string) {
  const directory = await mkdtemp("/var/tmp/osc-retirement-");
  roots.push(directory);
  const journal = join(directory, "journal");
  const mirror = join(directory, "mirror");
  const sourceDirectory = join(directory, "source");
  await mkdir(journal, { mode: 0o700 });
  await mkdir(mirror, { mode: 0o700 });
  await mkdir(join(sourceDirectory, "operations"), {
    recursive: true,
    mode: 0o700,
  });
  const coverage = await enrollLocalTombstoneStore({
    directory: journal,
    backupDirectory: mirror,
    originId: randomUUID(),
    retainedFrom: kept,
  });
  const store = new LocalTombstoneStore({
    directory: journal,
    backupDirectory: mirror,
    originId: coverage.origin_id,
  });
  const sourceWorkspaceId = randomUUID();
  await store.appendAndSync({
    version: 1,
    id: randomUUID(),
    origin_id: coverage.origin_id,
    workspace_id: sourceWorkspaceId,
    requested_at: new Date().toISOString(),
    subject: { kind: "workspace" },
    command_key_id: randomUUID(),
    deleted_command_hashes: [],
  });
  const source = await OwnedProcessRuntime.open({
    directory: sourceDirectory,
    installation: installation(project),
  });
  const readOwned = async (): Promise<OwnedJournalView> => {
    const current = await store.coverage();
    const records = [];
    for await (const record of store.records({ through: current.head.cursor }))
      records.push({ intent: record.intent, receipt: record.receipt });
    return { ...current, records };
  };
  const pins = {
    hostJournal: journal,
    hostMirror: mirror,
    originId: coverage.origin_id,
    ledgerId: coverage.ledger_id,
    requiredFrom: kept,
  };
  const targetWorkspaceId = randomUUID();
  const archiveHash = "cd".repeat(32);
  return {
    source,
    store,
    readOwned,
    pins,
    sourceWorkspaceId,
    targetWorkspaceId,
    archiveHash,
    fence: join(sourceDirectory, "operations", "migration-retirement.json"),
    receipt: join(sourceDirectory, "operations", "retirement.json"),
  };
}

function acquire(box: Awaited<ReturnType<typeof fixture>>) {
  return acquireMigrationRetirement({
    targetWorkspaceId: box.targetWorkspaceId,
    archiveHash: box.archiveHash,
    source: box.source,
    sourceWorkspaceId: box.sourceWorkspaceId,
    pins: box.pins,
    readOwned: box.readOwned,
  });
}

test("closing a retirement handle does not revoke the source fence", async () => {
  const box = await fixture("retresume");
  try {
    const first = await acquire(box);
    const seen = [];
    for await (const record of first.records()) seen.push(record);
    const journal = [];
    const coverage = await box.store.coverage();
    for await (const record of box.store.records({
      through: coverage.head.cursor,
    }))
      journal.push(record);
    expect(seen).toEqual(journal);
    expect(journal).toHaveLength(1);
    await first.close();
    await first.close();
    await expect(first.assertCurrent()).rejects.toMatchObject({
      code: "VERIFICATION_FAILED",
    });
    const fence = JSON.parse(await readFile(box.fence, "utf8")) as {
      revoked: boolean;
      retirement_id: string;
    };
    expect(fence.revoked).toBe(false);
    expect(fence.retirement_id).toBe(first.retirementId);
    const second = await acquire(box);
    expect(second.retirementId).toBe(first.retirementId);
    await second.assertCurrent();
    await expect(box.source.startServices(["api"])).rejects.toMatchObject({
      code: "MIGRATION_RETIRED",
    });
    await second.close();
  } finally {
    await box.source.close();
  }
});

test("an owner revocation on disk blocks the next acquire", async () => {
  const box = await fixture("retrevoke");
  try {
    const binding = await acquire(box);
    await binding.close();
    const current = JSON.parse(await readFile(box.fence, "utf8")) as Record<
      string,
      unknown
    >;
    current.revoked = true;
    await writeFile(box.fence, JSON.stringify(current), { mode: 0o600 });
    await expect(acquire(box)).rejects.toMatchObject({
      code: "VERIFICATION_FAILED",
    });
    expect(JSON.parse(await readFile(box.fence, "utf8")).revoked).toBe(true);
  } finally {
    await box.source.close();
  }
});

test("a missing receipt, missing fence, or changed source field fails closed", async () => {
  const box = await fixture("retmiss");
  try {
    const binding = await acquire(box);
    const fence = await readFile(box.fence, "utf8");
    const receipt = await readFile(box.receipt, "utf8");
    const changed = JSON.parse(fence) as { source_installation_id: string };
    changed.source_installation_id = randomUUID();
    await writeFile(box.fence, JSON.stringify(changed), { mode: 0o600 });
    await expect(binding.assertCurrent()).rejects.toMatchObject({
      code: "VERIFICATION_FAILED",
    });
    await writeFile(box.fence, fence, { mode: 0o600 });
    await rm(box.receipt);
    await expect(binding.assertCurrent()).rejects.toMatchObject({
      code: "VERIFICATION_FAILED",
    });
    await writeFile(box.receipt, receipt, { mode: 0o600 });
    await rm(box.fence);
    await expect(binding.assertCurrent()).rejects.toMatchObject({
      code: "VERIFICATION_FAILED",
    });
  } finally {
    await box.source.close();
  }
});
