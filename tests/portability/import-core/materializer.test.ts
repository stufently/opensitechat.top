import { assertSemanticRoundtrip } from "./semantic-roundtrip.js";
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { withFullCatalog, BLOB, BLOB_HASH } from "./full-catalog-fixture.js";
import { withTenant, quota, expectSqlState } from "./fixture.js";

test("all 22 nonempty exported families stage and activate with actual attachment ownership and accounting", async () => {
  await withFullCatalog(async (f) => {
    expect(f.rows.size).toBe(22);
    expect(
      (
        await f.db.root.query(
          "SELECT temporary_byte_cap::text cap FROM portability_jobs WHERE id=$1",
          [f.jobId],
        )
      ).rows[0].cap,
    ).toBe("4");
    const attachment = f.rows.get("attachments")![0]!;
    const writer = randomUUID(),
      object = randomUUID(),
      origin = randomUUID();
    const registered = await f.worker((tx) =>
      tx.query(
        "SELECT * FROM public.portability_import_register_attachment($1,$2,$3,$4,$5,$6,$7)",
        [f.jobId, f.fence, attachment.id, writer, object, origin, "local"],
      ),
    );
    const key = registered.rows[0].object_key as string;
    await f.storage.put(key, BLOB, "text/plain");
    await f.worker((tx) =>
      tx.query("SELECT public.portability_writer_terminal($1,$2,$3,$4)", [
        f.jobId,
        f.fence,
        writer,
        origin,
      ]),
    );
    await f.worker((tx) =>
      tx.query(
        "SELECT public.portability_import_bind_attachment($1::uuid,$2::integer,$3::text,$4::uuid,$5::text,$6::bigint)",
        [f.jobId, f.fence, attachment.id, object, BLOB_HASH, "4"],
      ),
    );
    await f.worker((tx) =>
      tx.query("SELECT public.portability_import_finish_stage($1,$2,$3)", [
        f.jobId,
        f.fence,
        f.uploaded.sha256,
      ]),
    );
    const nonce = (
      await f.worker((tx) =>
        tx.query("SELECT public.portability_import_seal($1,$2,$3) AS nonce", [
          f.jobId,
          f.fence,
          f.uploaded.sha256,
        ]),
      )
    ).rows[0].nonce;
    // A forged zero expense and a missing quota call must roll back ALL business/file-ledger transfers.
    const activate = (
      tx: import("../../../packages/db/src/tenant-transaction.js").TenantTx,
      fence = f.fence,
    ) =>
      tx.query(
        "SELECT public.portability_import_activate($1,$2,$3,$4,$5) AS bytes",
        [f.jobId, fence, nonce, f.actor.membershipId, f.actor.userId],
      );
    await expectSqlState(
      () =>
        withTenant(f.db.pool, f.actor.workspaceId, (tx) =>
          activate(tx, f.fence + 1),
        ),
      "42501",
    );
    await expectSqlState(
      () => withTenant(f.db.pool, f.actor.workspaceId, (tx) => activate(tx)),
      "42501",
    );
    await expectSqlState(
      () =>
        withTenant(f.db.pool, f.actor.workspaceId, async (tx) => {
          await activate(tx);
          await quota.commit(tx, {
            jobId: f.jobId,
            reservationId: f.reservationId,
            actualBytes: "0",
          });
        }),
      "42501",
    );
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int n FROM attachments WHERE workspace_id=$1",
          [f.actor.workspaceId],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int n FROM portability_objects WHERE job_id=$1",
          [f.jobId],
        )
      ).rows[0].n,
    ).toBe(1);
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int n FROM memberships WHERE workspace_id=$1",
          [f.actor.workspaceId],
        )
      ).rows[0].n,
    ).toBe(2);
    await withTenant(f.db.pool, f.actor.workspaceId, async (tx) => {
      const r = await tx.query(
        "SELECT public.portability_import_activate($1,$2,$3,$4,$5) AS bytes",
        [f.jobId, f.fence, nonce, f.actor.membershipId, f.actor.userId],
      );
      expect(r.rows[0].bytes).toBe("4");
      await quota.commit(tx, {
        jobId: f.jobId,
        reservationId: f.reservationId,
        actualBytes: "4",
      });
    });
    expect(
      (
        await f.db.root.query(
          "SELECT temporary_byte_cap FROM portability_jobs WHERE id=$1",
          [f.jobId],
        )
      ).rows[0].temporary_byte_cap,
    ).toBe(null);
    expect(
      (
        await f.db.root.query("SELECT lifecycle FROM workspaces WHERE id=$1", [
          f.actor.workspaceId,
        ])
      ).rows[0].lifecycle,
    ).toBe("active");
    expect(
      (
        await f.db.root.query(
          "SELECT used_bytes::text FROM storage_accounts WHERE workspace_id=$1",
          [f.actor.workspaceId],
        )
      ).rows[0].used_bytes,
    ).toBe("4");
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int n FROM attachment_objects WHERE workspace_id=$1 AND object_key=$2",
          [f.actor.workspaceId, key],
        )
      ).rows[0].n,
    ).toBe(1);
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int n FROM storage_reservations WHERE workspace_id=$1 AND state='settled'",
          [f.actor.workspaceId],
        )
      ).rows[0].n,
    ).toBe(1);
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int n FROM portability_objects WHERE job_id=$1",
          [f.jobId],
        )
      ).rows[0].n,
    ).toBe(0);
    const parts: Uint8Array[] = [];
    const read = (await f.storage.open(key)).getReader();
    try {
      for (;;) {
        const n = await read.read();
        if (n.done) break;
        parts.push(n.value);
      }
    } finally {
      read.releaseLock();
    }
    expect(Buffer.concat(parts)).toEqual(BLOB);
    const tables = [
      "sites",
      "site_origins",
      "visitors",
      "contacts",
      "conversations",
      "messages",
      "conversation_events",
      "attachments",
      "portable_actors",
      "invitations",
      "tags",
      "conversation_tags",
      "canned_replies",
      "knowledge_sources",
      "knowledge_source_versions",
      "knowledge_chunks",
      "business_schedules",
      "service_cycles",
      "csat_ratings",
      "ai_confirmed_resolutions",
      "audit_events",
    ];
    for (const table of tables)
      expect(
        (
          await f.db.root.query(
            `SELECT count(*)::int n FROM public.${table} WHERE workspace_id=$1`,
            [f.actor.workspaceId],
          )
        ).rows[0].n,
        table,
      ).toBeGreaterThan(0);

    await assertSemanticRoundtrip(f);
  });
});
