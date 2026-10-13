import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { expect, test } from "vitest";
import { withTenant } from "../../../packages/db/src/tenant-transaction.js";
import { PrivacyService } from "../../../packages/domain/src/privacy/deletion.js";
import {
  LocalTombstoneStore,
  enrollLocalTombstoneStore,
} from "../../../packages/adapters/src/privacy/tombstones.js";
import { LocalStorage } from "../../../packages/adapters/src/storage/local.js";
import { attachmentDatabase } from "../helpers/database.js";

test("real mirrored privacy intent and purge still erase a fenced visitor and workspace", async () => {
  const db = attachmentDatabase();
  const directory = await mkdtemp("/var/tmp/task14-transfer-privacy-");
  let privacy: PrivacyService | undefined;
  try {
    await db.start();
    const actor = (await db.member()).actor;
    const rows = await withTenant(db.pool, actor.workspaceId, async (tx) => {
      const site = (
        await tx.query(
          "INSERT INTO sites(workspace_id,name)VALUES($1,'erase source')RETURNING id",
          [actor.workspaceId],
        )
      ).rows[0].id;
      const visitor = (
        await tx.query(
          "INSERT INTO visitors(workspace_id,site_id)VALUES($1,$2)RETURNING id",
          [actor.workspaceId, site],
        )
      ).rows[0].id;
      await tx.query(
        "INSERT INTO conversations(workspace_id,site_id,visitor_id)VALUES($1,$2,$3)",
        [actor.workspaceId, site, visitor],
      );
      return { site, visitor };
    });
    const originId = randomUUID();
    const primary = `${directory}/journal`,
      mirror = `${directory}/mirror`;
    await mkdir(primary, { mode: 0o700 });
    await mkdir(mirror, { mode: 0o700 });
    await enrollLocalTombstoneStore({
      directory: primary,
      backupDirectory: mirror,
      originId,
      retainedFrom: "2020-01-01T00:00:00.000Z",
    });
    const journal = new LocalTombstoneStore({
      directory: primary,
      backupDirectory: mirror,
      originId,
    });
    privacy = new PrivacyService(
      db.pool,
      new LocalStorage(`${directory}/files`),
      journal,
      {
        hashingKey: db.config.hashingKey,
        queue: {
          async deleteEvent() {
            throw new Error("Fixture contains no outbox events");
          },
        },
      },
    );
    await withTenant(db.pool, actor.workspaceId, (tx) =>
      tx.query("SELECT transfer_begin($1::uuid,$2::uuid,$3::uuid,$4::text)", [
        randomUUID(),
        randomUUID(),
        actor.membershipId,
        actor.userId,
      ]),
    );
    const visitorJob = await privacy.requestDeletion(actor, {
      kind: "visitor",
      id: rows.visitor,
    });
    await privacy.reconcile(db.jobs);
    expect((await privacy.job(actor, visitorJob.id)).state).toBe("completed");
    const workspaceJob = await privacy.requestDeletion(actor, {
      kind: "workspace",
    });
    await privacy.reconcile(db.jobs);
    expect(
      (await privacy.jobForAccount({ userId: actor.userId }, workspaceJob.id))
        .state,
    ).toBe("completed");
    expect(
      (
        await db.root.query("SELECT lifecycle FROM workspaces WHERE id=$1", [
          actor.workspaceId,
        ])
      ).rows[0].lifecycle,
    ).toBe("deleted");
    expect(
      (
        await db.root.query(
          "SELECT count(*)::int AS n FROM portability_transfer_gates WHERE workspace_id=$1",
          [actor.workspaceId],
        )
      ).rows[0].n,
    ).toBe(0);
    expect((await journal.coverage()).head.cursor).toBe("2");
  } finally {
    await privacy?.stop();
    await db.stop();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

test("pre-fence claimed physical writer can finish before capture without admitting a new writer", async () => {
  const db = attachmentDatabase();
  const directory = await mkdtemp("/var/tmp/task14-transfer-terminal-");
  try {
    await db.start();
    const actor = (await db.member()).actor;
    const objectKey = `${actor.workspaceId}/${randomUUID()}`;
    const attachment = await withTenant(
      db.pool,
      actor.workspaceId,
      async (tx) => {
        const site = (
          await tx.query(
            "INSERT INTO sites(workspace_id,name)VALUES($1,'drain')RETURNING id",
            [actor.workspaceId],
          )
        ).rows[0].id;
        const visitor = (
          await tx.query(
            "INSERT INTO visitors(workspace_id,site_id)VALUES($1,$2)RETURNING id",
            [actor.workspaceId, site],
          )
        ).rows[0].id;
        return (
          await tx.query(
            "INSERT INTO attachments(workspace_id,site_id,visitor_id,uploader_scope,state,declared_mime,quarantine_key)VALUES($1,$2,$3,'visitor','processing','image/png',$4)RETURNING id",
            [actor.workspaceId, site, visitor, `${objectKey}-quarantine`],
          )
        ).rows[0].id;
      },
    );
    const claim = (
      await db.jobs.query("SELECT * FROM claim_attachment_job('process')")
    ).rows[0];
    expect(claim.attachment_id).toBe(attachment);
    const writer = randomUUID();
    await withTenant(db.pool, actor.workspaceId, (tx) =>
      tx.query(
        "INSERT INTO attachment_objects(workspace_id,attachment_id,object_key)VALUES($1,$2,$3)",
        [actor.workspaceId, attachment, objectKey],
      ),
    );
    await withTenant(db.pool, actor.workspaceId, (tx) =>
      tx.query(
        "INSERT INTO attachment_writers(id,workspace_id,attachment_id,object_key,storage_kind,state,deadline)VALUES($1,$2,$3,$4,'local','writing',now()+interval '1 minute')",
        [writer, actor.workspaceId, attachment, objectKey],
      ),
    );
    const gate = randomUUID();
    await withTenant(db.pool, actor.workspaceId, (tx) =>
      tx.query("SELECT transfer_begin($1::uuid,$2::uuid,$3::uuid,$4::text)", [
        gate,
        randomUUID(),
        actor.membershipId,
        actor.userId,
      ]),
    );
    const drain = () =>
      withTenant(
        db.jobs,
        actor.workspaceId,
        async (tx) =>
          (
            await tx.query("SELECT transfer_drain_status($1::uuid) AS status", [
              gate,
            ])
          ).rows[0].status,
      );
    expect(await drain()).toMatchObject({
      drained: false,
      attachment_writers: 1,
      attachment_jobs: 1,
    });
    const bytes = Buffer.from("actual terminal file");
    const storage = new LocalStorage(directory);
    await storage.put(objectKey, bytes, "image/png");
    await withTenant(db.pool, actor.workspaceId, async (tx) => {
      await tx.query(
        "UPDATE attachment_writers SET state='settled' WHERE id=$1",
        [writer],
      );
      await tx.query(
        "UPDATE attachments SET state='ready',ready_key=$2,byte_size=$3,mime='image/png',sha256=$4,updated_at=now() WHERE id=$1",
        [
          attachment,
          objectKey,
          bytes.length,
          createHash("sha256").update(bytes).digest("hex"),
        ],
      );
    });
    expect(await drain()).toMatchObject({
      drained: true,
      attachment_writers: 0,
      attachment_jobs: 0,
    });
    await expect(
      withTenant(db.pool, actor.workspaceId, (tx) =>
        tx.query(
          "UPDATE attachments SET filename='post-fence edit' WHERE id=$1",
          [attachment],
        ),
      ),
    ).rejects.toMatchObject({ code: "55000" });
  } finally {
    await db.stop();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
