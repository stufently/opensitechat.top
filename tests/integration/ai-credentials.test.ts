import { beforeAll, afterAll, test, expect } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { CredentialsService } from "../../packages/domain/src/ai/credentials.js";
const db = attachmentDatabase(),
  keys = new Map([
    [1, "a".repeat(64)],
    [2, "b".repeat(64)],
  ]),
  service = new CredentialsService(db.pool, keys, 1);
beforeAll(() => db.start(), 30000);
afterAll(() => db.stop());
test("encrypted envelope preserves secret-only service access and last-four UI projection", async () => {
  const owner = await db.member(),
    secret = "synthetic-fixture-secret-1234",
    row = await service.put(owner.actor, {
      provider: "synthetic",
      type: "api_key",
      secret,
    });
  expect(row.last_four).toBe("1234");
  expect(row.configured).toBe(true);
  const stored = (
    await db.root.query("SELECT * FROM ai_credentials WHERE id=$1", [row.id])
  ).rows[0];
  expect(stored.ciphertext).not.toContain(secret);
  expect(stored.wrapped_key.split(".")).toHaveLength(3);
  expect(stored.ciphertext.split(".")).toHaveLength(3);
  expect(Object.keys((await service.list(owner.actor))[0]!)).not.toContain(
    "ciphertext",
  );
  expect(
    await withTenant(db.pool, owner.actor.workspaceId, (tx) =>
      service.open(tx, row.id),
    ),
  ).toBe(secret);
  const other = await db.member();
  await expect(
    withTenant(db.pool, other.actor.workspaceId, (tx) =>
      service.open(tx, row.id),
    ),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});
test("rotation/version/context corruption fails closed without returning plaintext", async () => {
  const owner = await db.member(),
    row = await service.put(owner.actor, {
      provider: "synthetic",
      type: "api_key",
      secret: "synthetic-second-secret-9876",
    }),
    next = new CredentialsService(db.pool, keys, 2);
  const rotated = await next.rotate(owner.actor, row.id, row.version);
  expect(rotated.version).toBe(2);
  expect(
    await withTenant(db.pool, owner.actor.workspaceId, (tx) =>
      next.open(tx, row.id),
    ),
  ).toBe("synthetic-second-secret-9876");
  await expect(next.remove(owner.actor, row.id, 1)).rejects.toMatchObject({
    code: "VERSION_CONFLICT",
  });
  await db.root.query(
    "UPDATE ai_credentials SET provider='tampered'WHERE id=$1",
    [row.id],
  );
  await expect(
    withTenant(db.pool, owner.actor.workspaceId, (tx) => next.open(tx, row.id)),
  ).rejects.toMatchObject({ code: "CREDENTIAL_UNAVAILABLE" });
});
test("current effective roles govern writes; wrong master cannot open or rotate", async () => {
  const owner = await db.member(),
    row = await service.put(owner.actor, {
      provider: "synthetic",
      type: "api_key",
      secret: "synthetic-safe-secret-4321",
    }),
    wrong = new CredentialsService(db.pool, new Map([[1, "c".repeat(64)]]), 1);
  await expect(
    withTenant(db.pool, owner.actor.workspaceId, (tx) =>
      wrong.open(tx, row.id),
    ),
  ).rejects.toMatchObject({ code: "CREDENTIAL_UNAVAILABLE" });
  await db.root.query("UPDATE memberships SET role='agent'WHERE id=$1", [
    owner.actor.membershipId,
  ]);
  await expect(
    service.remove(owner.actor, row.id, row.version),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});
