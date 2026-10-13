import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { afterAll as after, beforeAll as before, test } from "vitest";
import { DomainError } from "../../packages/contracts/src/common.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";
import { RetentionService } from "../../packages/domain/src/privacy/retention.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";

const DAY = 86_400_000;

class MemoryStorage {
  readonly files = new Map<string, Buffer>();
  async put(key: string, body: Buffer) {
    this.files.set(key, Buffer.from(body));
  }
  async get(key: string) {
    return this.files.get(key) ?? null;
  }
  async delete(key: string) {
    this.files.delete(key);
  }
}

class MemoryLedger {
  readonly originId = randomUUID();
  readonly ledgerId = randomUUID();
  private saved: {
    intent: { id: string };
    receipt: { ledger_id: string; cursor: string; digest: string };
  }[] = [];

  async appendAndSync(intent: { id: string }) {
    const cursor = String(this.saved.length + 1).padStart(6, "0");
    const digest = createHash("sha256")
      .update(`${this.ledgerId}:${cursor}:${intent.id}`)
      .digest("hex");
    const receipt = { ledger_id: this.ledgerId, cursor, digest };
    this.saved.push({ intent, receipt });
    return receipt;
  }

  async coverage() {
    const head = this.saved.at(-1)?.receipt ?? {
      cursor: "000000",
      digest: createHash("sha256").update("genesis").digest("hex"),
    };
    return {
      ledger_id: this.ledgerId,
      origin_id: this.originId,
      retained_from: new Date(0).toISOString(),
      head: { cursor: head.cursor, digest: head.digest },
    };
  }

  async *records(input: { after?: string; through: string }) {
    for (const record of this.saved) {
      if (input.after && record.receipt.cursor <= input.after) continue;
      if (record.receipt.cursor > input.through) continue;
      yield record;
    }
  }
}

function domain(error: unknown, status: number, code?: string) {
  if (!(error instanceof DomainError)) return false;
  const item = error as DomainError & {
    status?: number;
    statusCode?: number;
    code?: string;
  };
  const got = item.status ?? item.statusCode;
  return (
    got === status &&
    (code == null || item.code === code || error.message === code)
  );
}

const db = attachmentDatabase();
before(async () => db.start());
after(async () => db.stop());

test("retention policy update", async () => {
  const now = new Date("2026-03-01T00:00:00.000Z");
  const { actor } = await db.member("owner");
  const agent = await db.member("agent", actor.workspaceId);
  const before = (
    await db.root.query("SELECT count(*)::int AS n FROM messages")
  ).rows[0].n;
  const retention = new RetentionService(
    db.pool,
    new PrivacyService(
      db.pool,
      new MemoryStorage() as never,
      new MemoryLedger() as never,
      {
        hashingKey: "retention-test-key",
      } as never,
    ),
    { hashingKey: "retention-test-key", now: () => now },
  );
  const initial = await retention.get(actor);
  assert.equal(initial.days, 365);
  assert.equal(initial.pending, null);
  assert.equal(initial.export_warning, false);

  await assert.rejects(
    () =>
      retention.update(agent.actor, {
        days: 30,
        expected_version: initial.version,
      }),
    (error: unknown) => domain(error, 403),
  );

  const lowered = await retention.update(actor, {
    days: 30,
    expected_version: initial.version,
  });
  const deleteAfter = new Date(now.getTime() + 14 * DAY).toISOString();
  assert.equal(lowered.days, 365);
  assert.deepEqual(lowered.pending, { days: 30, delete_after: deleteAfter });
  assert.equal(lowered.version, initial.version + 1);
  assert.equal(lowered.export_warning, true);

  await assert.rejects(
    () =>
      retention.update(actor, { days: 20, expected_version: initial.version }),
    (error: unknown) => domain(error, 409, "VERSION_CONFLICT"),
  );

  const retried = await retention.update(actor, {
    days: 30,
    expected_version: lowered.version,
  });
  assert.equal(retried.pending?.delete_after, deleteAfter);
  assert.equal(retried.days, 365);
  assert.equal(retried.version, lowered.version + 1);

  const raised = await retention.update(actor, {
    days: 3000,
    expected_version: retried.version,
  });
  assert.equal(raised.days, 3000);
  assert.equal(raised.pending, null);
  assert.equal(raised.export_warning, false);

  const stored = (
    await db.root.query(
      "SELECT retention_days, pending_retention_days, retention_delete_after FROM workspaces WHERE id=$1",
      [actor.workspaceId],
    )
  ).rows[0];
  assert.equal(Number(stored.retention_days), 3000);
  assert.equal(stored.pending_retention_days, null);
  assert.equal(stored.retention_delete_after, null);
  const afterCount = (
    await db.root.query("SELECT count(*)::int AS n FROM messages")
  ).rows[0].n;
  assert.equal(afterCount, before);
});
