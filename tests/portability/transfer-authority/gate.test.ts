import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { attachmentDatabase } from "../helpers/database.js";
import { withTenant } from "../../../packages/db/src/tenant-transaction.js";

test("transfer_begin fences source site updates and leaves other workspaces writable", async () => {
  const db = attachmentDatabase();
  try {
    await db.start();
    const source = await db.member();
    const target = await db.member();
    const sourceId = source.actor.workspaceId;
    const targetId = target.actor.workspaceId;
    expect(sourceId).not.toBe(targetId);

    const seeded = await withTenant(db.pool, sourceId, (tx) =>
      tx.query<{ id: string }>(
        "INSERT INTO sites (workspace_id, name) VALUES ($1, 'Before') RETURNING id",
        [sourceId],
      ),
    );
    const siteId = seeded.rows[0]!.id;
    const gateId = randomUUID();

    const begun = await withTenant(db.pool, sourceId, (tx) =>
      tx.query<{ gate: { state: string } }>(
        "SELECT public.transfer_begin($1::uuid, $2::uuid, $3::uuid, $4::text) AS gate",
        [gateId, targetId, source.actor.membershipId, source.actor.userId],
      ),
    );
    expect(begun.rows[0]!.gate.state).toBe("preparing");

    await expect(
      withTenant(db.pool, sourceId, (tx) =>
        tx.query("UPDATE sites SET name = 'After' WHERE id = $1", [siteId]),
      ),
    ).rejects.toMatchObject({ code: "55000", message: "TRANSFER_FENCED" });

    const other = await withTenant(db.pool, targetId, (tx) =>
      tx.query<{ id: string }>(
        "INSERT INTO sites (workspace_id, name) VALUES ($1, 'Other') RETURNING id",
        [targetId],
      ),
    );
    expect(other.rows[0]!.id).toBeTruthy();
  } finally {
    await db.stop();
  }
}, 30_000);

test("gate admission uses current Owner and refuses foreign context and direct mutation", async () => {
  const db = attachmentDatabase();
  try {
    await db.start();
    const source = (await db.member()).actor;
    const other = (await db.member()).actor;
    const admin = (await db.member("admin", source.workspaceId)).actor;
    const id = randomUUID();
    const begin = (actor: typeof source, target = other.workspaceId) =>
      withTenant(db.pool, source.workspaceId, (tx) =>
        tx.query(
          "SELECT transfer_begin($1::uuid,$2::uuid,$3::uuid,$4::text) AS gate",
          [id, target, actor.membershipId, actor.userId],
        ),
      );
    await expect(begin(admin)).rejects.toMatchObject({ code: "42501" });
    await expect(begin(other)).rejects.toMatchObject({ code: "42501" });
    const first = await begin(source);
    expect((await begin(source)).rows).toEqual(first.rows);
    await expect(begin(source, randomUUID())).rejects.toMatchObject({
      code: "22023",
    });
    await expect(
      withTenant(db.pool, source.workspaceId, (tx) =>
        tx.query(
          "UPDATE portability_transfer_gates SET state='canceled' WHERE id=$1",
          [id],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      withTenant(db.pool, other.workspaceId, (tx) =>
        tx.query("SELECT transfer_status($1::uuid)", [id]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      db.jobs.query(
        "SELECT transfer_begin($1::uuid,$2::uuid,$3::uuid,$4::text)",
        [randomUUID(), other.workspaceId, source.membershipId, source.userId],
      ),
    ).rejects.toMatchObject({ code: "42501" });
  } finally {
    await db.stop();
  }
}, 30_000);

test("fence waits for the existing source transaction and preserves its committed write", async () => {
  const db = attachmentDatabase();
  let release: (() => void) | undefined;
  let held: Promise<unknown> = Promise.resolve();
  let begun: Promise<unknown> = Promise.resolve();
  try {
    await db.start();
    const source = (await db.member()).actor;
    const target = randomUUID();
    const site = (
      await withTenant(db.pool, source.workspaceId, (tx) =>
        tx.query(
          "INSERT INTO sites(workspace_id,name)VALUES($1,'before')RETURNING id",
          [source.workspaceId],
        ),
      )
    ).rows[0].id;
    const latch = new Promise<void>((resolve) => {
      release = resolve;
    });
    let announce: (() => void) | undefined;
    const ready = new Promise<void>((resolve) => {
      announce = resolve;
    });
    held = withTenant(db.pool, source.workspaceId, async (tx) => {
      await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        source.workspaceId,
      ]);
      await tx.query(
        "UPDATE sites SET name='committed before gate' WHERE id=$1",
        [site],
      );
      announce?.();
      await latch;
    });
    void held.catch(() => {});
    await ready;
    let pid = 0;
    let failed: unknown;
    begun = withTenant(db.pool, source.workspaceId, async (tx) => {
      pid = Number(
        (await tx.query("SELECT pg_backend_pid() AS id")).rows[0].id,
      );
      return tx.query(
        "SELECT transfer_begin($1::uuid,$2::uuid,$3::uuid,$4::text)",
        [randomUUID(), target, source.membershipId, source.userId],
      );
    });
    void begun.catch((error: unknown) => {
      failed = error;
    });
    const deadline = Date.now() + 2500;
    for (;;) {
      if (failed) throw failed;
      if (pid) {
        const r = await db.root.query(
          "SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1",
          [pid],
        );
        if (r.rows[0]?.wait_event_type === "Lock") break;
      }
      if (Date.now() >= deadline)
        throw new Error("Gate did not wait on source workspace lock");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    release?.();
    await held;
    await begun;
    await expect(
      withTenant(db.pool, source.workspaceId, (tx) =>
        tx.query("UPDATE sites SET name='after' WHERE id=$1", [site]),
      ),
    ).rejects.toMatchObject({ code: "55000" });
    expect(
      (await db.root.query("SELECT name FROM sites WHERE id=$1", [site]))
        .rows[0].name,
    ).toBe("committed before gate");
  } finally {
    release?.();
    await Promise.allSettled([held, begun]);
    await db.stop();
  }
}, 30_000);

test("preparing gate preserves terminal writer receipts and technical security audit", async () => {
  const db = attachmentDatabase();
  try {
    await db.start();
    const actor = (await db.member()).actor;
    const writer = randomUUID();
    await withTenant(db.pool, actor.workspaceId, (tx) =>
      tx.query(
        "INSERT INTO attachment_writers(id,workspace_id,attachment_id,object_key,storage_kind,state,deadline)VALUES($1,$2,$3,'owned-fixture-object','remote','writing',now()+interval '1 minute')",
        [writer, actor.workspaceId, randomUUID()],
      ),
    );
    await withTenant(db.pool, actor.workspaceId, (tx) =>
      tx.query("SELECT transfer_begin($1::uuid,$2::uuid,$3::uuid,$4::text)", [
        randomUUID(),
        randomUUID(),
        actor.membershipId,
        actor.userId,
      ]),
    );
    await withTenant(db.pool, actor.workspaceId, async (tx) => {
      await tx.query(
        "UPDATE attachment_writers SET state='unknown' WHERE id=$1",
        [writer],
      );
      await tx.query(
        "INSERT INTO audit_events(workspace_id,actor_ref,action)VALUES($1,'{}','transfer.started')",
        [actor.workspaceId],
      );
    });
    expect(
      (
        await db.root.query(
          "SELECT state FROM attachment_writers WHERE id=$1",
          [writer],
        )
      ).rows[0].state,
    ).toBe("unknown");
  } finally {
    await db.stop();
  }
}, 30_000);
