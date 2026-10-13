import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
const db = attachmentDatabase();
const realtime = new Pool({ connectionString: db.config.realtimeUrl });
beforeAll(() => db.start());
afterAll(async () => {
  await realtime.end();
  await db.stop();
});
async function fixture() {
  const { actor } = await db.member();
  const site = (
    await db.root.query(
      "INSERT INTO sites(workspace_id,name)VALUES($1,'Privacy') RETURNING id",
      [actor.workspaceId],
    )
  ).rows[0].id;
  const visitor = (
    await db.root.query(
      "INSERT INTO visitors(workspace_id,site_id)VALUES($1,$2) RETURNING id",
      [actor.workspaceId, site],
    )
  ).rows[0].id;
  await db.root.query("SELECT set_config('app.workspace_id',$1,false)", [
    actor.workspaceId,
  ]);
  const conversation = (
    await db.root.query(
      "INSERT INTO conversations(workspace_id,site_id,visitor_id)VALUES($1,$2,$3) RETURNING id",
      [actor.workspaceId, site, visitor],
    )
  ).rows[0].id;
  return { actor, site, visitor, conversation };
}
const scopes = (values: unknown[]) =>
  realtime.query("SELECT * FROM privacy_live_scopes($1::jsonb)", [
    JSON.stringify(values),
  ]);
test("privacy metadata: only matching live parents and bounded safe fields", async () => {
  const f = await fixture();
  const input = {
    workspace_id: f.actor.workspaceId,
    site_id: f.site,
    visitor_id: f.visitor,
    conversation_id: f.conversation,
  };
  const rows = (
    await scopes([
      input,
      { workspace_id: f.actor.workspaceId },
      { ...input, visitor_id: randomUUID() },
    ])
  ).rows;
  expect(rows[0]).toEqual({
    scope_index: 0,
    alive: true,
    retention_floor: "0",
    public_retention_floor: "0",
    visibility_epoch: 0,
  });
  expect(rows[1]).toEqual({
    scope_index: 1,
    alive: true,
    retention_floor: null,
    public_retention_floor: null,
    visibility_epoch: null,
  });
  expect(rows[2].alive).toBe(false);
  await db.root.query("UPDATE visitors SET deleted_at=now() WHERE id=$1", [
    f.visitor,
  ]);
  expect((await scopes([input])).rows[0].alive).toBe(false);
  await expect(
    scopes(Array.from({ length: 2001 }, () => input)),
  ).rejects.toThrow();
  await expect(scopes([{ ...input, body: "forbidden" }])).rejects.toThrow();
  await expect(
    db.pool.query("SELECT * FROM privacy_live_scopes('[]')"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(realtime.query("SELECT * FROM visitors")).rejects.toMatchObject({
    code: "42501",
  });
});
test("privacy capability: runtime cannot inherit or forge privilege", async () => {
  expect(
    (
      await db.root.query(
        "SELECT rolcanlogin,rolsuper,rolbypassrls,rolinherit FROM pg_roles WHERE rolname='osc_privacy'",
      )
    ).rows[0],
  ).toEqual({
    rolcanlogin: false,
    rolsuper: false,
    rolbypassrls: false,
    rolinherit: false,
  });

  await expect(db.pool.query("SET ROLE osc_privacy")).rejects.toThrow();
  const { actor } = await db.member();
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.workspace_id',$1,true),set_config('app.privacy','true',true)",
      [actor.workspaceId],
    );
    await expect(
      client.query(
        "INSERT INTO privacy_execution_context(backend_pid,xid,job_id,fence) VALUES(pg_backend_pid(),txid_current(),$1,1)",
        [randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "42501" });
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

function intent(workspaceId: string, subject: unknown) {
  return {
    version: 1,
    id: randomUUID(),
    origin_id: randomUUID(),
    workspace_id: workspaceId,
    requested_at: new Date().toISOString(),
    subject,
    command_key_id: randomUUID(),
    deleted_command_hashes: [],
  };
}
test("privacy barrier: committed PREPARING closes visitor reads before journal receipt", async () => {
  const f = await fixture();
  await withTenant(db.root, f.actor.workspaceId, (tx) =>
    tx.query(
      "INSERT INTO messages(workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id)VALUES($1,$2,$3,1,1,'visitor','private body',$4)",
      [f.actor.workspaceId, f.site, f.conversation, randomUUID()],
    ),
  );
  const i = intent(f.actor.workspaceId, {
    kind: "visitor",
    visitor_id: f.visitor,
  });
  await withTenant(db.pool, f.actor.workspaceId, (tx) =>
    tx.query("SELECT privacy_begin($1,$2,$3,$4)", [
      i,
      f.actor.membershipId,
      f.actor.userId,
      "a".repeat(64),
    ]),
  );
  const v = (
    await db.root.query(
      "SELECT identity_version,deleted_at FROM visitors WHERE id=$1",
      [f.visitor],
    )
  ).rows[0];
  expect(v.identity_version).toBe(2);
  expect(v.deleted_at).not.toBeNull();
  const j = (
    await db.root.query("SELECT state,receipt FROM privacy_jobs WHERE id=$1", [
      i.id,
    ])
  ).rows[0];
  expect(j).toEqual({ state: "preparing", receipt: null });
  expect(
    (
      await withTenant(db.pool, f.actor.workspaceId, (tx) =>
        tx.query("SELECT id FROM messages WHERE conversation_id=$1", [
          f.conversation,
        ]),
      )
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await scopes([
        { workspace_id: f.actor.workspaceId, conversation_id: f.conversation },
      ])
    ).rows[0].alive,
  ).toBe(false);
});
test("retention barrier: hides exact expired rows and preserves newer history/contact", async () => {
  const f = await fixture();
  await db.root.query("UPDATE workspaces SET retention_days=30 WHERE id=$1", [
    f.actor.workspaceId,
  ]);
  const old = randomUUID(),
    fresh = randomUUID();
  await withTenant(db.root, f.actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO messages(id,workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id,created_at) VALUES($1,$3,$4,$5,1,1,'visitor','old',$6,now()-interval'60days'),($2,$3,$4,$5,2,2,'visitor','fresh',$7,now())",
      [
        old,
        fresh,
        f.actor.workspaceId,
        f.site,
        f.conversation,
        randomUUID(),
        randomUUID(),
      ],
    );
    await tx.query(
      "UPDATE conversations SET next_seq=3,last_public_seq=2 WHERE id=$1",
      [f.conversation],
    );
  });
  const cutoff = new Date(Date.now() - 31 * 86400000).toISOString();
  const i = intent(f.actor.workspaceId, {
    kind: "range",
    conversation_id: f.conversation,
    cutoff,
    through_seq: "2",
  });
  await withTenant(db.pool, f.actor.workspaceId, (tx) =>
    tx.query("SELECT privacy_begin_range($1)", [i]),
  );
  const visible = await withTenant(db.pool, f.actor.workspaceId, (tx) =>
    tx.query("SELECT id FROM messages WHERE conversation_id=$1", [
      f.conversation,
    ]),
  );
  expect(visible.rows.map((r) => r.id)).toEqual([fresh]);
  expect(
    (
      await db.root.query("SELECT id FROM messages WHERE conversation_id=$1", [
        f.conversation,
      ])
    ).rowCount,
  ).toBe(2);
  expect(
    (
      await db.root.query("SELECT deleted_at FROM visitors WHERE id=$1", [
        f.visitor,
      ])
    ).rows[0].deleted_at,
  ).toBeNull();
});

test("privacy workers: global two and one per workspace with stale fence rejection", async () => {
  const workspaces = [] as string[];
  for (let n = 0; n < 3; n++) {
    const { actor } = await db.member();
    workspaces.push(actor.workspaceId);
    for (let j = 0; j < 2; j++)
      await db.root.query(
        "INSERT INTO privacy_jobs(workspace_id,subject_kind,subject_id,intent,receipt,state,phase)VALUES($1,'visitor',$2,'{}','{}','queued','drain')",
        [actor.workspaceId, randomUUID()],
      );
  }
  const claimed = await Promise.all(
    [0, 1, 2, 3].map(() => db.jobs.query("SELECT * FROM claim_privacy_job()")),
  );
  const rows = claimed.flatMap((x) => x.rows);
  expect(rows).toHaveLength(2);
  expect(new Set(rows.map((r) => r.workspace_id)).size).toBe(2);
  const one = rows[0]!;
  expect(
    (
      await withTenant(db.pool, one.workspace_id, (tx) =>
        tx.query("SELECT privacy_job_current($1,$2) AS ok", [
          one.id,
          one.fence + 1,
        ]),
      )
    ).rows[0].ok,
  ).toBe(false);
  await expect(
    withTenant(db.pool, one.workspace_id, (tx) =>
      tx.query("SELECT privacy_purge_step($1,$2)", [one.id, one.fence + 1]),
    ),
  ).rejects.toThrow();
  await expect(
    db.pool.query("SELECT privacy_settle_quiesced_writers($1)", [randomUUID()]),
  ).rejects.toMatchObject({ code: "42501" });
});

test("restore writer capability settles only matching local origin, never remote or foreign writers", async () => {
  const { actor } = await db.member(),
    origin = randomUUID(),
    foreign = randomUUID();
  for (const [kind, source] of [
    ["local", origin],
    ["remote", origin],
    ["unknown", origin],
    ["local", foreign],
  ])
    await db.root.query(
      "INSERT INTO attachment_writers(workspace_id,attachment_id,object_key,state,deadline,storage_kind,writer_origin_id)VALUES($1,$2,$3,'unknown',now()-interval'1day',$4,$5)",
      [actor.workspaceId, randomUUID(), `images/${randomUUID()}`, kind, source],
    );
  expect(
    (
      await db.jobs.query("SELECT privacy_settle_quiesced_writers($1) AS n", [
        origin,
      ])
    ).rows[0].n,
  ).toBe(1);
  expect(
    (
      await db.jobs.query("SELECT privacy_settle_quiesced_writers($1) AS n", [
        origin,
      ])
    ).rows[0].n,
  ).toBe(0);
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int AS n FROM attachment_writers WHERE workspace_id=$1 AND state='unknown'",
        [actor.workspaceId],
      )
    ).rows[0].n,
  ).toBe(3);
});

test("startup replay gate retains completed history and is job-role only", async () => {
  await expect(
    db.pool.query("SELECT privacy_requires_replay()"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    realtime.query("SELECT privacy_requires_replay()"),
  ).rejects.toMatchObject({ code: "42501" });
  const f = await fixture();
  await db.root.query(
    "INSERT INTO privacy_jobs(workspace_id,subject_kind,subject_id,intent,receipt,state,phase,completed_at)VALUES($1,'visitor',$2,'{}','{}','completed','done',now())",
    [f.actor.workspaceId, f.visitor],
  );
  expect(
    (await db.jobs.query("SELECT privacy_requires_replay() AS required"))
      .rows[0].required,
  ).toBe(true);
});

test("retention barrier hides a copied event even when event timestamp is newer", async () => {
  const f = await fixture();
  await db.root.query("UPDATE workspaces SET retention_days=30 WHERE id=$1", [
    f.actor.workspaceId,
  ]);
  await withTenant(db.root, f.actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO messages(workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id,created_at)VALUES($1,$2,$3,1,1,'visitor','expired',$4,now()-interval'60days')",
      [f.actor.workspaceId, f.site, f.conversation, randomUUID()],
    );
    await tx.query(
      "INSERT INTO conversation_events(workspace_id,conversation_id,site_id,seq,public_seq,type,payload)VALUES($1,$2,$3,1,1,'message.created','{\"body\":\"expired\"}')",
      [f.actor.workspaceId, f.conversation, f.site],
    );
    await tx.query(
      "UPDATE conversations SET next_seq=2,last_public_seq=1 WHERE id=$1",
      [f.conversation],
    );
  });
  const i = intent(f.actor.workspaceId, {
    kind: "range",
    conversation_id: f.conversation,
    cutoff: new Date(Date.now() - 31 * 86400000).toISOString(),
    through_seq: "1",
  });
  await withTenant(db.pool, f.actor.workspaceId, (tx) =>
    tx.query("SELECT privacy_begin_range($1)", [i]),
  );
  expect(
    (
      await withTenant(db.pool, f.actor.workspaceId, (tx) =>
        tx.query("SELECT * FROM conversation_events WHERE conversation_id=$1", [
          f.conversation,
        ]),
      )
    ).rowCount,
  ).toBe(0);
});

test("private functions ignore caller temporary membership shadows", async () => {
  const f = await fixture();
  const agent = (await db.member("agent", f.actor.workspaceId)).actor;
  const i = intent(f.actor.workspaceId, {
    kind: "visitor",
    visitor_id: f.visitor,
  });
  await expect(
    withTenant(db.pool, f.actor.workspaceId, async (tx) => {
      await tx.query(
        "CREATE TEMP TABLE memberships ON COMMIT DROP AS SELECT * FROM public.memberships WHERE id=$1",
        [agent.membershipId],
      );
      await tx.query("UPDATE pg_temp.memberships SET role='owner'");
      await tx.query(
        "GRANT SELECT,UPDATE ON pg_temp.memberships TO osc_privacy",
      );
      return tx.query("SELECT privacy_begin($1,$2,$3,$4)", [
        i,
        agent.membershipId,
        agent.userId,
        "b".repeat(64),
      ]);
    }),
  ).rejects.toThrow();
  expect(
    (await db.root.query("SELECT id FROM privacy_jobs WHERE id=$1", [i.id]))
      .rowCount,
  ).toBe(0);
});
