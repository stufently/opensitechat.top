import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { withFullCatalog, BLOB, BLOB_HASH } from "./full-catalog-fixture.js";
import { withTenant } from "./fixture.js";

test("an ordinary tenant cannot borrow the quota exclusion of a sealed leased import", async () => {
  await withFullCatalog(async (f) => {
    const attachment = f.rows.get("attachments")![0]!;
    const writer = randomUUID(),
      object = randomUUID(),
      origin = randomUUID();
    const registered = await f.worker((tx) =>
      tx.query(
        "SELECT * FROM portability_import_register_attachment($1,$2,$3,$4,$5,$6,$7)",
        [f.jobId, f.fence, attachment.id, writer, object, origin, "local"],
      ),
    );
    await f.storage.put(registered.rows[0].object_key, BLOB, "text/plain");
    await f.worker((tx) =>
      tx.query("SELECT portability_writer_terminal($1,$2,$3,$4)", [
        f.jobId,
        f.fence,
        writer,
        origin,
      ]),
    );
    await f.worker((tx) =>
      tx.query("SELECT portability_import_bind_attachment($1,$2,$3,$4,$5,$6)", [
        f.jobId,
        f.fence,
        attachment.id,
        object,
        BLOB_HASH,
        "4",
      ]),
    );
    await f.worker((tx) =>
      tx.query("SELECT portability_import_finish_stage($1,$2,$3)", [
        f.jobId,
        f.fence,
        f.uploaded.sha256,
      ]),
    );
    await f.worker((tx) =>
      tx.query("SELECT portability_import_seal($1,$2,$3)", [
        f.jobId,
        f.fence,
        f.uploaded.sha256,
      ]),
    );
    const context = (
      await f.db.root.query(
        "SELECT phase,import_stage_receipt IS NOT NULL AS staged FROM portability_jobs WHERE id=$1",
        [f.jobId],
      )
    ).rows[0];
    expect(context).toEqual({ phase: "apply", staged: true });
    await expect(
      withTenant(f.db.pool, f.actor.workspaceId, (tx) =>
        tx.query(
          "INSERT INTO sites(workspace_id,name) VALUES($1,'Untrusted write')",
          [f.actor.workspaceId],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int AS n FROM sites WHERE workspace_id=$1",
          [f.actor.workspaceId],
        )
      ).rows[0].n,
    ).toBe(0);
  });
}, 120_000);
