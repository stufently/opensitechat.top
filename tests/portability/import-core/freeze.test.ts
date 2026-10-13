import { expect, test } from "vitest";
import { setup } from "./activation-fixture.js";
import {
  withImportValidation,
  expectSqlState,
  claimJob,
  withTenant,
} from "./fixture.js";
test("verified stage set is frozen across a reclaimed fence and cannot be upserted again", async () => {
  await withImportValidation(async (db, services) => {
    const f = await setup(db, services);
    await f.admit();
    const payload = {
      id: f.proof.sourceWorkspaceId,
      name: "Frozen",
      retention_days: 365,
      pending_retention_days: null,
      retention_delete_after: null,
      created_at: f.proof.snapshotAt,
      updated_at: f.proof.snapshotAt,
    };
    const stage = (fence: number) =>
      f.worker((tx) =>
        tx.query("SELECT public.portability_import_stage($1,$2,$3,$4,$5)", [
          f.job,
          fence,
          "workspace",
          "0",
          JSON.stringify(payload),
        ]),
      );
    await stage(f.fence);
    await f.worker((tx) =>
      tx.query("SELECT public.portability_import_finish_stage($1,$2,$3)", [
        f.job,
        f.fence,
        f.upload.ref.sha256,
      ]),
    );
    await expectSqlState(() => stage(f.fence), "42501");
    await db.root.query(
      "UPDATE portability_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [f.job],
    );
    const next = await claimJob(db);
    expect(next.id).toBe(f.job);
    expect(next.fence).toBeGreaterThan(f.fence);
    await expectSqlState(() => stage(next.fence), "42501");
    const context = (
      await f.worker((tx) =>
        tx.query("SELECT public.portability_import_context($1,$2) AS ctx", [
          f.job,
          next.fence,
        ]),
      )
    ).rows[0].ctx;
    expect(context.phase).toBe("objects");
    expect(context.archive_hash).toBe(f.upload.ref.sha256);
    await expectSqlState(
      () =>
        withTenant(db.pool, f.actor.workspaceId, (tx) =>
          tx.query("SELECT public.portability_import_context($1,$2)", [
            f.job,
            next.fence,
          ]),
        ),
      "42501",
    );
    expect(
      (
        await db.root.query(
          "SELECT count(*)::int n FROM portability_rows WHERE job_id=$1",
          [f.job],
        )
      ).rows[0].n,
    ).toBe(1);
  });
});

import { randomUUID } from "node:crypto";
import { withFullCatalog } from "./full-catalog-fixture.js";
test("zero-byte attachment needs its own ready binding before the verified stage can freeze", async () => {
  await withFullCatalog(
    async (f) => {
      const finish = () =>
        f.worker((tx) =>
          tx.query("SELECT public.portability_import_finish_stage($1,$2,$3)", [
            f.jobId,
            f.fence,
            f.uploaded.sha256,
          ]),
        );
      await expectSqlState(finish, "42501");
      const attachment = f.rows.get("attachments")![0]!;
      const object = randomUUID(),
        writer = randomUUID(),
        origin = randomUUID();
      const r = await f.worker((tx) =>
        tx.query(
          "SELECT * FROM public.portability_import_register_attachment($1,$2,$3,$4,$5,$6,$7)",
          [f.jobId, f.fence, attachment.id, writer, object, origin, "local"],
        ),
      );
      const key = String(r.rows[0].object_key);
      const coords = (
        await f.db.root.query(
          "SELECT visitor_id,conversation_id,message_created_at,tombstone_seq FROM portability_objects WHERE object_id=$1",
          [object],
        )
      ).rows[0];
      expect(coords.visitor_id).toBe(
        await f.resolve("visitors", attachment.visitor_id as string),
      );
      expect(coords.conversation_id).toBe(
        await f.resolve("conversations", attachment.conversation_id as string),
      );
      await expectSqlState(finish, "42501");
      await f.storage.put(key, f.blob, "text/plain");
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
          "SELECT public.portability_import_bind_attachment($1,$2,$3,$4,$5,$6)",
          [f.jobId, f.fence, attachment.id, object, f.blobHash, "0"],
        ),
      );
      await finish();
      expect(
        (
          await f.db.root.query(
            "SELECT phase FROM portability_jobs WHERE id=$1",
            [f.jobId],
          )
        ).rows[0].phase,
      ).toBe("objects");
    },
    { blob: Buffer.alloc(0) },
  );
});
