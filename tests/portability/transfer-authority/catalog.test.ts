import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { withTenant } from "../../../packages/db/src/tenant-transaction.js";
import { attachmentDatabase } from "../helpers/database.js";

type Db = ReturnType<typeof attachmentDatabase>;
async function source(db: Db) {
  const actor = (await db.member()).actor;
  const ids = await withTenant(db.pool, actor.workspaceId, async (tx) => {
    const site = (
      await tx.query(
        "INSERT INTO sites(workspace_id,name)VALUES($1,'Source')RETURNING id",
        [actor.workspaceId],
      )
    ).rows[0].id;
    const visitor = (
      await tx.query(
        "INSERT INTO visitors(workspace_id,site_id)VALUES($1,$2)RETURNING id",
        [actor.workspaceId, site],
      )
    ).rows[0].id;
    const reply = (
      await tx.query(
        "INSERT INTO canned_replies(workspace_id,title,shortcut,body)VALUES($1,'Reply','reply','body')RETURNING id",
        [actor.workspaceId],
      )
    ).rows[0].id;
    const attachment = (
      await tx.query(
        "INSERT INTO attachments(workspace_id,site_id,visitor_id,uploader_scope,state,declared_mime,quarantine_key)VALUES($1,$2,$3,'visitor','processing','image/png',$4)RETURNING id",
        [
          actor.workspaceId,
          site,
          visitor,
          `${actor.workspaceId}/${randomUUID()}`,
        ],
      )
    ).rows[0].id;
    return { site, visitor, reply, attachment };
  });
  const gate = randomUUID();
  const fence = () =>
    withTenant(db.pool, actor.workspaceId, (tx) =>
      tx.query("SELECT transfer_begin($1::uuid,$2::uuid,$3::uuid,$4::text)", [
        gate,
        randomUUID(),
        actor.membershipId,
        actor.userId,
      ]),
    );
  return { ...ids, actor, gate, fence };
}

test("all business guards reject source mutations including OLD-workspace move", async () => {
  const db = attachmentDatabase();
  try {
    await db.start();
    const s = await source(db);
    const other = (await db.member()).actor;
    await s.fence();
    for (const [sql, params] of [
      [
        "INSERT INTO contacts(workspace_id,site_id,visitor_id,display_name)VALUES($1,$2,$3,'post fence')",
        [s.actor.workspaceId, s.site, s.visitor],
      ],
      [
        "UPDATE workspaces SET name='post fence' WHERE id=$1",
        [s.actor.workspaceId],
      ],
      [
        "INSERT INTO knowledge_sources(workspace_id,site_id,title,body)VALUES($1,$2,'post fence','body')",
        [s.actor.workspaceId, s.site],
      ],
    ] as const) {
      await expect(
        withTenant(db.pool, s.actor.workspaceId, (tx) =>
          tx.query(sql, [...params]),
        ),
      ).rejects.toMatchObject({ code: "55000", message: "TRANSFER_FENCED" });
    }
    // Bypass ordinary tenant RLS solely to exercise both sides of the trigger:
    // moving an existing source row cannot evade the OLD-workspace fence.
    await expect(
      db.root.query("UPDATE canned_replies SET workspace_id=$2 WHERE id=$1", [
        s.reply,
        other.workspaceId,
      ]),
    ).rejects.toMatchObject({ code: "55000", message: "TRANSFER_FENCED" });
    const guarded = (
      await db.root.query(`SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
      WHERE NOT t.tgisinternal AND t.tgfoid='public.transfer_business_write_guard()'::regprocedure`)
    ).rows.map((r) => r.relname);
    for (const table of [
      "workspaces",
      "memberships",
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
      "site_engagement",
    ])
      expect(guarded, table).toContain(table);
  } finally {
    await db.stop();
  }
}, 30_000);

test("background attachment claim skips fenced source and admits another actual workspace", async () => {
  const db = attachmentDatabase();
  try {
    await db.start();
    const s = await source(db);
    const other = await source(db);
    await s.fence();
    const claim = await db.jobs.query(
      "SELECT * FROM claim_attachment_job('process')",
    );
    expect(claim.rows).toHaveLength(1);
    expect(claim.rows[0].workspace_id).toBe(other.actor.workspaceId);
    expect(claim.rows[0].attachment_id).toBe(other.attachment);
    expect(
      (
        await db.root.query(
          "SELECT fence FROM attachment_jobs WHERE attachment_id=$1",
          [s.attachment],
        )
      ).rows[0].fence,
    ).toBe(0);
    await expect(
      withTenant(db.pool, s.actor.workspaceId, (tx) =>
        tx.query(
          "INSERT INTO attachment_writers(workspace_id,attachment_id,object_key,storage_kind,state,deadline)VALUES($1,$2,'forbidden-new-writer','remote','writing',now()+interval '1 minute')",
          [s.actor.workspaceId, s.attachment],
        ),
      ),
    ).rejects.toMatchObject({ code: "55000" });
  } finally {
    await db.stop();
  }
}, 30_000);

test("expired unknown remote writer blocks actual drain until a terminal receipt", async () => {
  const db = attachmentDatabase();
  try {
    await db.start();
    const s = await source(db);
    const writer = randomUUID();
    await withTenant(db.pool, s.actor.workspaceId, (tx) =>
      tx.query(
        "INSERT INTO attachment_writers(id,workspace_id,attachment_id,object_key,storage_kind,state,deadline)VALUES($1,$2,$3,'remote-unknown','remote','unknown',now()-interval '1 day')",
        [writer, s.actor.workspaceId, s.attachment],
      ),
    );
    await s.fence();
    const status = () =>
      withTenant(
        db.jobs,
        s.actor.workspaceId,
        async (tx) =>
          (
            await tx.query("SELECT transfer_drain_status($1::uuid) AS status", [
              s.gate,
            ])
          ).rows[0].status,
      );
    expect(await status()).toMatchObject({
      drained: false,
      attachment_writers: 1,
    });
    expect(
      (
        await db.root.query(
          "SELECT state FROM attachment_writers WHERE id=$1",
          [writer],
        )
      ).rows[0].state,
    ).toBe("unknown");
    await withTenant(db.pool, s.actor.workspaceId, (tx) =>
      tx.query("UPDATE attachment_writers SET state='settled' WHERE id=$1", [
        writer,
      ]),
    );
    expect(await status()).toMatchObject({
      drained: true,
      attachment_writers: 0,
    });
    await expect(
      withTenant(db.pool, s.actor.workspaceId, (tx) =>
        tx.query("SELECT transfer_drain_status($1::uuid)", [s.gate]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  } finally {
    await db.stop();
  }
}, 30_000);
