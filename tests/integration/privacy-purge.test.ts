import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { afterAll, beforeAll, expect, test } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";
import { RetentionService } from "../../packages/domain/src/privacy/retention.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import {
  assertCommandNotDeleted,
  commandKeyId,
  deletedCommandHash,
} from "../../packages/domain/src/privacy/tombstones.js";
import {
  LocalTombstoneStore,
  enrollLocalTombstoneStore,
} from "../../packages/adapters/src/privacy/tombstones.js";
import { fixtureStorage } from "../fixtures/storage.js";
import type { StoragePort } from "../../packages/domain/src/ports/storage.js";

const db = attachmentDatabase();
let root: string, store: LocalTombstoneStore, storage: StoragePort;
const ago = (days: number) =>
  new Date(Date.now() - days * 86400000).toISOString();

beforeAll(async () => {
  await db.start();
  root = await mkdtemp("/var/tmp/task14-helper-privacy-");
  const directory = `${root}/journal`,
    backupDirectory = `${root}/mirror`,
    originId = randomUUID();
  await mkdir(directory, { mode: 0o700 });
  await mkdir(backupDirectory, { mode: 0o700 });
  await enrollLocalTombstoneStore({
    directory,
    backupDirectory,
    originId,
    retainedFrom: "2020-01-01T00:00:00.000Z",
  });
  store = new LocalTombstoneStore({ directory, backupDirectory, originId });
  storage = await fixtureStorage(`${root}/files`);
}, 120_000);
afterAll(async () => {
  await db.stop();
  await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const { actor } = await db.member();
  const site = (
    await db.root.query(
      "INSERT INTO sites(workspace_id,name) VALUES($1,'Privacy') RETURNING id",
      [actor.workspaceId],
    )
  ).rows[0].id as string;
  const visitor = (
    await db.root.query(
      "INSERT INTO visitors(workspace_id,site_id) VALUES($1,$2) RETURNING id",
      [actor.workspaceId, site],
    )
  ).rows[0].id as string;
  return { actor, site, visitor };
}
function privacy() {
  return new PrivacyService(db.pool, storage, store, {
    queue: { async deleteEvent() {} },
    hashingKey: db.config.hashingKey,
  });
}
async function untilDone(
  service: PrivacyService,
  actor: Awaited<ReturnType<typeof fixture>>["actor"],
  jobId: string,
) {
  for (let i = 0; i < 20; i++) {
    await service.tick(db.jobs);
    if (
      (await service.jobForAccount({ userId: actor.userId }, jobId)).state ===
      "completed"
    )
      return service.jobForAccount({ userId: actor.userId }, jobId);
  }
  throw new Error("privacy job did not complete");
}

test("purge: visitor payload and storage keys go, sibling visitor stays", async () => {
  const f = await fixture();
  const other = (
    await db.root.query(
      "INSERT INTO visitors(workspace_id,site_id) VALUES($1,$2) RETURNING id",
      [f.actor.workspaceId, f.site],
    )
  ).rows[0].id as string;
  const cid = randomUUID(),
    mid = randomUUID(),
    aid = randomUUID();
  const keys = [
    `quarantine/${randomUUID()}`,
    `ready/${randomUUID()}`,
    `failed/${randomUUID()}`,
  ];
  for (const key of keys)
    await storage.put(key, new Uint8Array([1, 2, 3]), "image/png");
  const ocid = randomUUID();
  await withTenant(db.root, f.actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO contacts(workspace_id,site_id,visitor_id,display_name,email,phone) VALUES($1,$2,$3,'Erase','erase-me@example.test','+10000000000')",
      [f.actor.workspaceId, f.site, f.visitor],
    );
    await tx.query(
      "INSERT INTO contacts(workspace_id,site_id,visitor_id,email) VALUES($1,$2,$3,'keep-me@example.test')",
      [f.actor.workspaceId, f.site, other],
    );
    await tx.query(
      "INSERT INTO conversations(id,workspace_id,site_id,visitor_id,next_seq,last_public_seq) VALUES($1,$2,$3,$4,2,1)",
      [cid, f.actor.workspaceId, f.site, f.visitor],
    );
    await tx.query(
      "INSERT INTO messages(id,workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id) VALUES($1,$2,$3,$4,1,1,'visitor','erase me',$5)",
      [mid, f.actor.workspaceId, f.site, cid, randomUUID()],
    );
    await tx.query(
      "INSERT INTO conversations(id,workspace_id,site_id,visitor_id,next_seq,last_public_seq) VALUES($1,$2,$3,$4,2,1)",
      [ocid, f.actor.workspaceId, f.site, other],
    );
    await tx.query(
      "INSERT INTO messages(workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id) VALUES($1,$2,$3,1,1,'visitor','keep me',$4)",
      [f.actor.workspaceId, f.site, ocid, randomUUID()],
    );
    await tx.query(
      "INSERT INTO storage_accounts(workspace_id,used_bytes) VALUES($1,3) ON CONFLICT(workspace_id) DO UPDATE SET used_bytes=3",
      [f.actor.workspaceId],
    );
    await tx.query(
      "INSERT INTO attachments(id,workspace_id,site_id,visitor_id,uploader_scope,conversation_id,message_id,ordinal,state,declared_mime,mime,quarantine_key,ready_key,byte_size) VALUES($1,$2,$3,$4,'visitor',$5,$6,0,'ready','image/png','image/png',$7,$8,3)",
      [aid, f.actor.workspaceId, f.site, f.visitor, cid, mid, keys[0], keys[1]],
    );
    await tx.query(
      "INSERT INTO storage_reservations(workspace_id,attachment_id,amount,state) VALUES($1,$2,3,'settled')",
      [f.actor.workspaceId, aid],
    );
    for (const key of keys)
      await tx.query(
        "INSERT INTO attachment_objects(workspace_id,attachment_id,object_key) VALUES($1,$2,$3)",
        [f.actor.workspaceId, aid, key],
      );
  });
  const kept = (
    await db.root.query(
      "SELECT m.body,c.email FROM messages m JOIN contacts c ON c.visitor_id=$1 WHERE m.conversation_id=$2",
      [other, ocid],
    )
  ).rows[0];
  const service = privacy();
  try {
    const job = await service.requestDeletion(f.actor, {
      kind: "visitor",
      id: f.visitor,
    });
    const done = await untilDone(service, f.actor, job.id);
    expect(JSON.stringify(done)).not.toMatch(
      /erase-me@example\.test|erase me|\+10000000000/,
    );
    for (const key of keys) await expect(storage.open(key)).rejects.toThrow();
    for (const table of [
      "attachments",
      "storage_reservations",
      "attachment_objects",
      "messages",
      "conversations",
      "contacts",
      "visitors",
    ]) {
      const col =
        table === "messages" || table === "conversations" ? "visitor" : "id";
      if (table === "messages")
        expect(
          (
            await db.root.query(
              "SELECT id FROM messages WHERE conversation_id=$1",
              [cid],
            )
          ).rowCount,
        ).toBe(0);
      else if (table === "conversations")
        expect(
          (
            await db.root.query("SELECT id FROM conversations WHERE id=$1", [
              cid,
            ])
          ).rowCount,
        ).toBe(0);
      else
        expect(
          (
            await db.root.query(
              `SELECT 1 FROM ${table} WHERE ${table === "storage_reservations" || table === "attachment_objects" ? "attachment_id" : table === "contacts" ? "visitor_id" : "id"}=$1`,
              [table === "contacts" || table === "visitors" ? f.visitor : aid],
            )
          ).rowCount,
        ).toBe(0);
      void col;
    }
    expect(
      Number(
        (
          await db.root.query(
            "SELECT used_bytes FROM storage_accounts WHERE workspace_id=$1",
            [f.actor.workspaceId],
          )
        ).rows[0].used_bytes,
      ),
    ).toBe(0);
    expect(
      (
        await db.root.query(
          "SELECT m.body,c.email FROM messages m JOIN contacts c ON c.visitor_id=$1 WHERE m.conversation_id=$2",
          [other, ocid],
        )
      ).rows[0],
    ).toEqual(kept);
    expect(
      (await db.root.query("SELECT id FROM visitors WHERE id=$1", [other]))
        .rowCount,
    ).toBe(1);
  } finally {
    await service.stop();
  }
}, 60_000);

test("retention: holes stay, floors stay, range stops at seq 2", async () => {
  const f = await fixture();
  const cid = randomUUID(),
    createKey = randomUUID();
  const rows = [1, 2, 3, 4].map((seq) => ({
    seq,
    id: randomUUID(),
    client: randomUUID(),
    body: seq % 2 ? "new" : "old",
    at: seq % 2 ? new Date().toISOString() : ago(400),
  }));
  await withTenant(db.root, f.actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO contacts(workspace_id,site_id,visitor_id,email) VALUES($1,$2,$3,'stay@example.test')",
      [f.actor.workspaceId, f.site, f.visitor],
    );
    await tx.query(
      "INSERT INTO conversations(id,workspace_id,site_id,visitor_id,next_seq,last_public_seq) VALUES($1,$2,$3,$4,5,4)",
      [cid, f.actor.workspaceId, f.site, f.visitor],
    );
    for (const row of rows)
      await tx.query(
        "INSERT INTO messages(id,workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,sender_id,body,client_message_id,created_at) VALUES($1,$2,$3,$4,$5,$5,'agent',$6,$7,$8,$9)",
        [
          row.id,
          f.actor.workspaceId,
          f.site,
          cid,
          row.seq,
          f.actor.membershipId,
          row.body,
          row.client,
          row.at,
        ],
      );
    await tx.query(
      "INSERT INTO message_dedup(workspace_id,site_id,conversation_id,sender_scope,client_message_id,request_hash,message_id) VALUES($1,$2,$3,$4,$5,'kept',$6)",
      [
        f.actor.workspaceId,
        f.site,
        cid,
        `member:${f.actor.membershipId}`,
        rows[1]!.client,
        rows[1]!.id,
      ],
    );
    await tx.query(
      "INSERT INTO command_idempotency(workspace_id,actor_scope,command,key,request_hash,result_ref) VALUES($1,$2,'conversation.create',$3,'kept',$4::jsonb)",
      [
        f.actor.workspaceId,
        `member:${f.actor.membershipId}`,
        createKey,
        JSON.stringify({ conversation_id: cid, message_id: rows[1]!.id }),
      ],
    );
  });
  const service = privacy();
  const retention = new RetentionService(db.pool, service, {
    hashingKey: db.config.hashingKey,
  });
  const chat = new ConversationsService(db.pool, {
    hashingKey: db.config.hashingKey,
  });
  try {
    for (let i = 0; i < 3; i++) {
      await retention.tick(db.jobs);
      await service.tick(db.jobs);
    }
    const left = (
      await db.root.query(
        "SELECT seq FROM messages WHERE conversation_id=$1 ORDER BY seq",
        [cid],
      )
    ).rows.map((r) => Number(r.seq));
    expect(left).toEqual([1, 3]);
    const conv = (
      await db.root.query(
        "SELECT retention_floor,public_retention_floor FROM conversations WHERE id=$1",
        [cid],
      )
    ).rows[0];
    expect(Number(conv.retention_floor)).toBe(0);
    expect(Number(conv.public_retention_floor)).toBe(0);
    expect(
      Number(
        (
          await db.root.query(
            "SELECT visibility_epoch FROM realtime_heads WHERE conversation_id=$1",
            [cid],
          )
        ).rows[0].visibility_epoch,
      ),
    ).toBeGreaterThan(0);
    const truncated = (
      await db.root.query(
        "SELECT payload FROM conversation_events WHERE conversation_id=$1 AND type='history.truncated'",
        [cid],
      )
    ).rows;
    expect(truncated).toHaveLength(1);
    expect(JSON.stringify(truncated[0].payload)).not.toMatch(/old|new/);
    expect(
      (
        await db.root.query(
          "SELECT digest FROM deleted_command_keys WHERE workspace_id=$1 AND command_key_id=$2",
          [f.actor.workspaceId, commandKeyId(db.config.hashingKey)],
        )
      ).rows.map((r) => r.digest),
    ).toContain(
      deletedCommandHash(db.config.hashingKey, {
        workspaceId: f.actor.workspaceId,
        command: "message.send",
        conversationId: cid,
        actorScope: `member:${f.actor.membershipId}`,
        key: rows[1]!.client,
      }),
    );
    await expect(
      chat.sendMessage(f.actor, cid, {
        body: "again",
        client_message_id: rows[1]!.client,
        attachment_ids: [],
      }),
    ).rejects.toMatchObject({ code: "CONTENT_DELETED" });
    await expect(
      withTenant(db.pool, f.actor.workspaceId, (tx) =>
        assertCommandNotDeleted(tx, db.config.hashingKey, {
          workspaceId: f.actor.workspaceId,
          command: "conversation.create",
          actorScope: `member:${f.actor.membershipId}`,
          key: createKey,
        }),
      ),
    ).rejects.toMatchObject({ code: "CONTENT_DELETED" });
    expect(
      (await db.root.query("SELECT id FROM visitors WHERE id=$1", [f.visitor]))
        .rowCount,
    ).toBe(1);
    expect(
      (
        await db.root.query("SELECT email FROM contacts WHERE visitor_id=$1", [
          f.visitor,
        ])
      ).rows[0].email,
    ).toBe("stay@example.test");
    const g = await fixture();
    const gid = randomUUID();
    const rangeRows = [1, 2, 3, 4].map((seq) => ({
      seq,
      id: randomUUID(),
      at: seq === 2 || seq === 4 ? ago(400) : new Date().toISOString(),
    }));
    await withTenant(db.root, g.actor.workspaceId, async (tx) => {
      await tx.query(
        "INSERT INTO conversations(id,workspace_id,site_id,visitor_id,next_seq,last_public_seq) VALUES($1,$2,$3,$4,5,4)",
        [gid, g.actor.workspaceId, g.site, g.visitor],
      );
      for (const row of rangeRows)
        await tx.query(
          "INSERT INTO messages(id,workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id,created_at) VALUES($1,$2,$3,$4,$5,$5,'visitor',$6,$7,$8)",
          [
            row.id,
            g.actor.workspaceId,
            g.site,
            gid,
            row.seq,
            `m${row.seq}`,
            randomUUID(),
            row.at,
          ],
        );
    });
    const ranged = await service.requestRange(
      g.actor.workspaceId,
      gid,
      ago(366),
      "2",
      [],
    );
    await service.tick(db.jobs);
    expect((await service.job(g.actor, ranged.id)).state).toBe("completed");
    expect(
      (
        await db.root.query(
          "SELECT seq FROM messages WHERE conversation_id=$1 ORDER BY seq",
          [gid],
        )
      ).rows.map((r) => Number(r.seq)),
    ).toEqual([1, 3, 4]);
  } finally {
    await service.stop();
  }
}, 60_000);

test("purge: expired writing writer blocks until real settlement", async () => {
  const f = await fixture();
  const cid = randomUUID(),
    mid = randomUUID(),
    aid = randomUUID(),
    objectKey = `quarantine/${randomUUID()}`;
  await withTenant(db.root, f.actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO conversations(id,workspace_id,site_id,visitor_id,next_seq,last_public_seq) VALUES($1,$2,$3,$4,2,1)",
      [cid, f.actor.workspaceId, f.site, f.visitor],
    );
    await tx.query(
      "INSERT INTO messages(id,workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id) VALUES($1,$2,$3,$4,1,1,'visitor','held',$5)",
      [mid, f.actor.workspaceId, f.site, cid, randomUUID()],
    );
    await tx.query(
      "INSERT INTO attachments(id,workspace_id,site_id,visitor_id,uploader_scope,conversation_id,message_id,ordinal,state,declared_mime,quarantine_key) VALUES($1,$2,$3,$4,'visitor',$5,$6,0,'uploading','image/png',$7)",
      [aid, f.actor.workspaceId, f.site, f.visitor, cid, mid, objectKey],
    );
    await tx.query(
      "INSERT INTO attachment_writers(workspace_id,attachment_id,object_key,state,deadline) VALUES($1,$2,$3,'writing',now()-interval '1 day')",
      [f.actor.workspaceId, aid, objectKey],
    );
  });
  const writer = (
    await db.root.query(
      "SELECT state,deadline FROM attachment_writers WHERE attachment_id=$1",
      [aid],
    )
  ).rows[0];
  expect(writer.state).toBe("writing");
  expect(new Date(writer.deadline).getTime()).toBeLessThan(Date.now());
  const service = privacy();
  try {
    const job = await service.requestDeletion(f.actor, {
      kind: "visitor",
      id: f.visitor,
    });
    await expect(service.tick(db.jobs)).rejects.toMatchObject({
      code: "RETRY_REQUIRED",
    });
    expect((await service.job(f.actor, job.id)).state).toBe("retrying");
    await storage.put(objectKey, new Uint8Array([7]), "image/png");
    await db.root.query(
      "UPDATE attachment_writers SET state='settled' WHERE attachment_id=$1",
      [aid],
    );
    await db.root.query("UPDATE privacy_jobs SET due_at=now() WHERE id=$1", [
      job.id,
    ]);
    expect((await untilDone(service, f.actor, job.id)).state).toBe("completed");
    await expect(storage.open(objectKey)).rejects.toThrow();
    expect(
      (await db.root.query("SELECT id FROM attachments WHERE id=$1", [aid]))
        .rowCount,
    ).toBe(0);
  } finally {
    await service.stop();
  }
}, 60_000);

test("purge: empty workspace drops site rows and keeps the account", async () => {
  const { actor } = await db.member();
  const site = (
    await db.root.query(
      "INSERT INTO sites(workspace_id,name) VALUES($1,'Erase') RETURNING id",
      [actor.workspaceId],
    )
  ).rows[0].id as string;
  await withTenant(db.root, actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO site_origins(workspace_id,site_id,origin) VALUES($1,$2,'https://erase.test')",
      [actor.workspaceId, site],
    );
    await tx.query(
      "INSERT INTO site_identity_keys(workspace_id,site_id,encrypted_secret) VALUES($1,$2,'cipher')",
      [actor.workspaceId, site],
    );
    await tx.query(
      "INSERT INTO tags(workspace_id,name,normalized_name,color) VALUES($1,'Hello','hello','#112233')",
      [actor.workspaceId],
    );
    await tx.query(
      "INSERT INTO canned_replies(workspace_id,site_id,title,shortcut,body) VALUES($1,$2,'Hi','hi','Hello')",
      [actor.workspaceId, site],
    );
    await tx.query(
      "INSERT INTO invitations(workspace_id,email,role,token_hash,expires_at,invited_by) VALUES($1,'invite@example.test','agent',$2,now()+interval '1 day',$3)",
      [actor.workspaceId, randomUUID(), actor.membershipId],
    );
    await tx.query(
      "INSERT INTO knowledge_sources(workspace_id,site_id,title,body) VALUES($1,$2,'Doc','Body')",
      [actor.workspaceId, site],
    );
  });
  const service = privacy();
  try {
    const job = await service.requestDeletion(actor, { kind: "workspace" });
    const done = await untilDone(service, actor, job.id);
    expect(done.state).toBe("completed");
    // Enumerate only in the test: production capability uses its fixed literal catalog.
    const scoped = (
      await db.root.query(
        "SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema=c.table_schema AND t.table_name=c.table_name WHERE c.table_schema='public' AND c.column_name='workspace_id' AND t.table_type='BASE TABLE' ORDER BY c.table_name",
      )
    ).rows;
    const retained = new Set([
      "privacy_jobs",
      "privacy_financial_records",
      "privacy_financial_accounts",
      "deleted_command_keys",
    ]);
    for (const row of scoped) {
      const table = String(row.table_name);
      expect(table).toMatch(/^[a-z_]+$/);
      if (retained.has(table)) continue;
      expect(
        (
          await db.root.query(
            `SELECT count(*)::int n FROM "${table}" WHERE workspace_id=$1`,
            [actor.workspaceId],
          )
        ).rows[0].n,
        table,
      ).toBe(0);
    }

    expect(
      JSON.stringify(
        await service.jobForAccount({ userId: actor.userId }, job.id),
      ),
    ).not.toMatch(/invite@example\.test|cipher|Hello/);
    expect(
      (
        await db.root.query("SELECT lifecycle FROM workspaces WHERE id=$1", [
          actor.workspaceId,
        ])
      ).rows[0].lifecycle,
    ).toBe("deleted");
    for (const [sql, arg] of [
      ["SELECT id FROM sites WHERE workspace_id=$1", actor.workspaceId],
      [
        "SELECT origin FROM site_origins WHERE workspace_id=$1",
        actor.workspaceId,
      ],
      [
        "SELECT workspace_id FROM site_identity_keys WHERE workspace_id=$1",
        actor.workspaceId,
      ],
      ["SELECT id FROM tags WHERE workspace_id=$1", actor.workspaceId],
      [
        "SELECT id FROM canned_replies WHERE workspace_id=$1",
        actor.workspaceId,
      ],
      ["SELECT id FROM invitations WHERE workspace_id=$1", actor.workspaceId],
      [
        "SELECT id FROM knowledge_sources WHERE workspace_id=$1",
        actor.workspaceId,
      ],
    ] as const)
      expect((await db.root.query(sql, [arg])).rowCount).toBe(0);
    expect(
      (await db.auth.query('SELECT id FROM "user" WHERE id=$1', [actor.userId]))
        .rowCount,
    ).toBe(1);
    expect(
      (
        await db.auth.query('SELECT id FROM "session" WHERE "userId"=$1', [
          actor.userId,
        ])
      ).rowCount,
    ).toBeGreaterThan(0);
    expect(
      (
        await db.auth.query('SELECT id FROM "account" WHERE "userId"=$1', [
          actor.userId,
        ])
      ).rowCount,
    ).toBeGreaterThan(0);
  } finally {
    await service.stop();
  }
}, 60_000);

test("visitor barrier cancels notification and webhook leases before their payload rows are purged", async () => {
  const f = await fixture(),
    cid = randomUUID(),
    event = randomUUID(),
    notification = randomUUID(),
    endpoint = randomUUID(),
    webEvent = randomUUID(),
    delivery = randomUUID();
  await withTenant(db.root, f.actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO conversations(id,workspace_id,site_id,visitor_id,next_seq,last_public_seq)VALUES($1,$2,$3,$4,2,1)",
      [cid, f.actor.workspaceId, f.site, f.visitor],
    );
    await tx.query(
      "INSERT INTO conversation_events(id,workspace_id,site_id,conversation_id,seq,public_seq,type,payload)VALUES($1,$2,$3,$4,1,1,'message.created','{}')",
      [event, f.actor.workspaceId, f.site, cid],
    );
    await tx.query(
      "INSERT INTO outbox_events(id,workspace_id,aggregate_id,event_type,dedupe_key,payload)VALUES($1::uuid,$2,$3,'message.created',$1::uuid::text,'{}')",
      [event, f.actor.workspaceId, cid],
    );
    await tx.query(
      "INSERT INTO notification_deliveries(id,workspace_id,event_id,conversation_id,site_id,membership_id,channel,event_type,state)VALUES($1,$2,$3,$4,$5,$6,'email','message.created','running')",
      [
        notification,
        f.actor.workspaceId,
        event,
        cid,
        f.site,
        f.actor.membershipId,
      ],
    );
    await tx.query(
      "UPDATE notification_jobs SET lease_until=now()+interval'1minute',fence=7 WHERE job_id=$1",
      [notification],
    );
    await tx.query(
      "INSERT INTO notification_journal(workspace_id,job_id,event_id,fence,attempt,state)VALUES($1,$2,$3,7,1,'started')",
      [f.actor.workspaceId, notification, event],
    );
    await tx.query(
      "INSERT INTO webhook_endpoints(id,workspace_id,url,event_types,sealed_secret)VALUES($1,$2,'https://hook.test/',ARRAY['message.created'],'sealed')",
      [endpoint, f.actor.workspaceId],
    );
    await tx.query(
      "INSERT INTO webhook_events(id,workspace_id,canonical_event_id,event_type,occurred_at)VALUES($1,$2,$3,'message.created',now())",
      [webEvent, f.actor.workspaceId, event],
    );
    await tx.query(
      "INSERT INTO webhook_deliveries(id,workspace_id,event_id,endpoint_id,endpoint_version,state,lease_until,fence)VALUES($1,$2,$3,$4,1,'running',now()+interval'1minute',9)",
      [delivery, f.actor.workspaceId, webEvent, endpoint],
    );
    await tx.query(
      "INSERT INTO webhook_journal(workspace_id,delivery_id,event_id,fence,attempt,state)VALUES($1,$2,$3,9,1,'started')",
      [f.actor.workspaceId, delivery, webEvent],
    );
  });
  const service = privacy();
  try {
    const job = await service.requestDeletion(f.actor, {
      kind: "visitor",
      id: f.visitor,
    });
    expect(
      (
        await db.root.query(
          "SELECT state,lease_until FROM notification_jobs WHERE job_id=$1",
          [notification],
        )
      ).rows[0],
    ).toEqual({ state: "suppressed", lease_until: null });
    expect(
      (
        await db.root.query(
          "SELECT state,lease_until,fence FROM webhook_deliveries WHERE id=$1",
          [delivery],
        )
      ).rows[0],
    ).toEqual({ state: "suppressed", lease_until: null, fence: 10 });
    await untilDone(service, f.actor, job.id);
    for (const [table, column, value] of [
      ["notification_journal", "job_id", notification],
      ["notification_jobs", "job_id", notification],
      ["notification_deliveries", "id", notification],
      ["webhook_journal", "delivery_id", delivery],
      ["webhook_deliveries", "id", delivery],
      ["webhook_events", "id", webEvent],
      ["conversation_events", "id", event],
      ["outbox_events", "id", event],
    ] as const)
      expect(
        (
          await db.root.query(`SELECT 1 FROM ${table} WHERE ${column}=$1`, [
            value,
          ])
        ).rowCount,
        table,
      ).toBe(0);
    expect(
      (
        await db.root.query("SELECT id FROM webhook_endpoints WHERE id=$1", [
          endpoint,
        ])
      ).rowCount,
    ).toBe(1);
  } finally {
    await service.stop();
  }
});

test("retention drains more than one event batch before removing its last expired message", async () => {
  const f = await fixture(),
    cid = randomUUID();
  await withTenant(db.root, f.actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO conversations(id,workspace_id,site_id,visitor_id,next_seq,last_public_seq)VALUES($1,$2,$3,$4,1002,1)",
      [cid, f.actor.workspaceId, f.site, f.visitor],
    );
    await tx.query(
      "INSERT INTO messages(workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id,created_at)VALUES($1,$2,$3,1001,1,'visitor','old',$4,now()-interval'400days')",
      [f.actor.workspaceId, f.site, cid, randomUUID()],
    );
    await tx.query(
      "INSERT INTO conversation_events(workspace_id,site_id,conversation_id,seq,type,payload,created_at)SELECT $1,$2,$3,n,'conversation.assigned','{}',now()-interval'400days' FROM generate_series(1,1000)n",
      [f.actor.workspaceId, f.site, cid],
    );
    await tx.query(
      "INSERT INTO conversation_events(workspace_id,site_id,conversation_id,seq,public_seq,type,payload)VALUES($1,$2,$3,1001,1,'message.created','{\"body\":\"old\"}')",
      [f.actor.workspaceId, f.site, cid],
    );
  });
  const service = privacy();
  try {
    const job = await service.requestRange(
      f.actor.workspaceId,
      cid,
      new Date(Date.now() - 366 * 86400000).toISOString(),
      "1001",
      [],
    );
    for (let n = 0; n < 20; n++) {
      await service.tick(db.jobs);
      if ((await service.job(f.actor, job.id)).state === "completed") break;
    }
    expect((await service.job(f.actor, job.id)).state).toBe("completed");
    expect(
      (
        await db.root.query(
          "SELECT seq FROM conversation_events WHERE conversation_id=$1 AND type<>'history.truncated'",
          [cid],
        )
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await db.root.query(
          "SELECT id FROM messages WHERE conversation_id=$1",
          [cid],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await service.stop();
  }
});

test("purge: failed queue cleanup keeps canonical IDs and cannot complete", async () => {
  const f = await fixture(),
    cid = randomUUID(),
    eid = randomUUID();
  await withTenant(db.root, f.actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO conversations(id,workspace_id,site_id,visitor_id,next_seq,last_public_seq) VALUES($1,$2,$3,$4,2,1)",
      [cid, f.actor.workspaceId, f.site, f.visitor],
    );
    await tx.query(
      "INSERT INTO conversation_events(id,workspace_id,site_id,conversation_id,seq,public_seq,type,payload) VALUES($1,$2,$3,$4,1,1,'message.created','{}')",
      [eid, f.actor.workspaceId, f.site, cid],
    );
    await tx.query(
      "INSERT INTO outbox_events(id,workspace_id,aggregate_id,event_type,dedupe_key,payload) VALUES($1::uuid,$2,$3,'message.created',$1::text,'{}')",
      [eid, f.actor.workspaceId, cid],
    );
  });
  let fail = true;
  const deleted: string[] = [];
  const service = new PrivacyService(db.pool, storage, store, {
    hashingKey: db.config.hashingKey,
    queue: {
      async deleteEvent(input: { workspaceId: string; eventId: string }) {
        expect(input.workspaceId).toBe(f.actor.workspaceId);
        expect(
          (
            await db.root.query(
              "SELECT id FROM conversation_events WHERE id=$1",
              [input.eventId],
            )
          ).rowCount,
        ).toBe(1);
        if (fail) throw new Error("queue unavailable");
        deleted.push(input.eventId);
      },
    },
  });
  try {
    const job = await service.requestDeletion(f.actor, {
      kind: "visitor",
      id: f.visitor,
    });
    await expect(service.tick(db.jobs)).rejects.toBeDefined();
    expect((await service.job(f.actor, job.id)).state).toBe("retrying");
    expect(
      (
        await db.root.query("SELECT id FROM conversation_events WHERE id=$1", [
          eid,
        ])
      ).rowCount,
    ).toBe(1);
    fail = false;
    await db.root.query("UPDATE privacy_jobs SET due_at=now() WHERE id=$1", [
      job.id,
    ]);
    expect((await untilDone(service, f.actor, job.id)).state).toBe("completed");
    expect(deleted).toEqual([eid]);
    expect(
      (await db.root.query("SELECT id FROM outbox_events WHERE id=$1", [eid]))
        .rowCount,
    ).toBe(0);
    expect(
      (
        await db.root.query(
          "SELECT event_id FROM privacy_queue_deletions WHERE job_id=$1",
          [job.id],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await service.stop();
  }
}, 60_000);

test("range: copied message event is hidden and live cursors stay", async () => {
  const g = await fixture();
  const gid = randomUUID();
  const oldId = randomUUID();
  const liveId = randomUUID();
  const copyId = randomUUID();
  const keepId = randomUUID();
  const staleReader = randomUUID();
  const liveReader = randomUUID();
  const staleTyper = randomUUID();
  const liveTyper = randomUUID();
  const secret = "copied-secret-body";
  await withTenant(db.root, g.actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO conversations(id,workspace_id,site_id,visitor_id,next_seq,last_public_seq) VALUES($1,$2,$3,$4,8,3)",
      [gid, g.actor.workspaceId, g.site, g.visitor],
    );
    await tx.query(
      "INSERT INTO messages(id,workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id,created_at) VALUES($1,$2,$3,$4,1,1,'visitor',$5,$6,$7)",
      [oldId, g.actor.workspaceId, g.site, gid, secret, randomUUID(), ago(400)],
    );
    await tx.query(
      "INSERT INTO messages(id,workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id,created_at) VALUES($1,$2,$3,$4,2,2,'visitor','live message',$5,now())",
      [liveId, g.actor.workspaceId, g.site, gid, randomUUID()],
    );
    await tx.query(
      "INSERT INTO conversation_events(id,workspace_id,site_id,conversation_id,seq,public_seq,type,payload,created_at) VALUES($1,$2,$3,$4,5,3,'message.copied',$5::jsonb,now())",
      [
        copyId,
        g.actor.workspaceId,
        g.site,
        gid,
        JSON.stringify({ message: { id: oldId, body: secret } }),
      ],
    );
    await tx.query(
      "INSERT INTO conversation_events(id,workspace_id,site_id,conversation_id,seq,type,payload,created_at) VALUES($1,$2,$3,$4,6,'note.kept',$5::jsonb,now())",
      [
        keepId,
        g.actor.workspaceId,
        g.site,
        gid,
        JSON.stringify({ note: "unrelated-later-event" }),
      ],
    );
    await tx.query(
      "INSERT INTO typing_snapshots(workspace_id,site_id,conversation_id,reader_kind,reader_id,audience,active,expires_at,updated_at) VALUES($1,$2,$3,'member',$4,'member',false,$5,$5)",
      [g.actor.workspaceId, g.site, gid, staleTyper, ago(400)],
    );
    await tx.query(
      "INSERT INTO typing_snapshots(workspace_id,site_id,conversation_id,reader_kind,reader_id,audience,active,expires_at,updated_at) VALUES($1,$2,$3,'member',$4,'member',true,now()+interval '1 hour',now())",
      [g.actor.workspaceId, g.site, gid, liveTyper],
    );
    await tx.query(
      "INSERT INTO read_positions(workspace_id,site_id,conversation_id,reader_kind,reader_id,delivered_public_seq,read_public_seq,delivered_seq,read_seq) VALUES($1,$2,$3,'member',$4,3,3,5,5)",
      [g.actor.workspaceId, g.site, gid, staleReader],
    );
    await tx.query(
      "INSERT INTO read_positions(workspace_id,site_id,conversation_id,reader_kind,reader_id,delivered_public_seq,read_public_seq,delivered_seq,read_seq) VALUES($1,$2,$3,'member',$4,2,2,2,2)",
      [g.actor.workspaceId, g.site, gid, liveReader],
    );
  });
  const service = privacy();
  try {
    const ranged = await service.requestRange(
      g.actor.workspaceId,
      gid,
      ago(366),
      "1",
      [],
    );
    const visible = await withTenant(db.pool, g.actor.workspaceId, (tx) =>
      tx.query(
        "SELECT id, payload::text AS payload FROM conversation_events WHERE conversation_id=$1 ORDER BY seq",
        [gid],
      ),
    );
    expect(visible.rows.map((row) => row.id)).toEqual([keepId]);
    expect(JSON.stringify(visible.rows)).not.toMatch(/copied-secret-body/);
    expect(
      (
        await db.root.query("SELECT id FROM conversation_events WHERE id=$1", [
          copyId,
        ])
      ).rowCount,
    ).toBe(1);
    await service.tick(db.jobs);
    expect((await service.job(g.actor, ranged.id)).state).toBe("completed");
    expect(
      (
        await db.root.query("SELECT id FROM conversation_events WHERE id=$1", [
          copyId,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await db.root.query(
          "SELECT payload->>'note' AS note FROM conversation_events WHERE id=$1",
          [keepId],
        )
      ).rows[0].note,
    ).toBe("unrelated-later-event");
    expect(
      (
        await db.root.query(
          "SELECT seq FROM messages WHERE conversation_id=$1 ORDER BY seq",
          [gid],
        )
      ).rows.map((row) => Number(row.seq)),
    ).toEqual([2]);
    expect(
      (
        await db.root.query(
          "SELECT reader_id FROM typing_snapshots WHERE conversation_id=$1",
          [gid],
        )
      ).rows.map((row) => row.reader_id),
    ).toEqual([liveTyper]);
    const cursors = (
      await db.root.query(
        "SELECT reader_id, delivered_seq, read_seq, delivered_public_seq, read_public_seq FROM read_positions WHERE conversation_id=$1 ORDER BY delivered_seq",
        [gid],
      )
    ).rows;
    expect(cursors).toEqual([
      {
        reader_id: staleReader,
        delivered_seq: "0",
        read_seq: "0",
        delivered_public_seq: "0",
        read_public_seq: "0",
      },
      {
        reader_id: liveReader,
        delivered_seq: "2",
        read_seq: "2",
        delivered_public_seq: "2",
        read_public_seq: "2",
      },
    ]);
  } finally {
    await service.stop();
  }
}, 60_000);

test("purge: storage delete that ignores abort does not quiesce", async () => {
  const f = await fixture();
  const cid = randomUUID(),
    mid = randomUUID(),
    aid = randomUUID(),
    objectKey = `ready/${randomUUID()}`;
  await storage.put(objectKey, new Uint8Array([9]), "image/png");
  await withTenant(db.root, f.actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO conversations(id,workspace_id,site_id,visitor_id,next_seq,last_public_seq) VALUES($1,$2,$3,$4,2,1)",
      [cid, f.actor.workspaceId, f.site, f.visitor],
    );
    await tx.query(
      "INSERT INTO messages(id,workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id) VALUES($1,$2,$3,$4,1,1,'visitor','held',$5)",
      [mid, f.actor.workspaceId, f.site, cid, randomUUID()],
    );
    await tx.query(
      "INSERT INTO storage_accounts(workspace_id,used_bytes) VALUES($1,1) ON CONFLICT(workspace_id) DO UPDATE SET used_bytes=1",
      [f.actor.workspaceId],
    );
    await tx.query(
      "INSERT INTO attachments(id,workspace_id,site_id,visitor_id,uploader_scope,conversation_id,message_id,ordinal,state,declared_mime,mime,quarantine_key,ready_key,byte_size) VALUES($1,$2,$3,$4,'visitor',$5,$6,0,'ready','image/png','image/png',$7,$7,1)",
      [aid, f.actor.workspaceId, f.site, f.visitor, cid, mid, objectKey],
    );
    await tx.query(
      "INSERT INTO storage_reservations(workspace_id,attachment_id,amount,state) VALUES($1,$2,1,'settled')",
      [f.actor.workspaceId, aid],
    );
    await tx.query(
      "INSERT INTO attachment_objects(workspace_id,attachment_id,object_key) VALUES($1,$2,$3)",
      [f.actor.workspaceId, aid, objectKey],
    );
  });
  let release!: () => void;
  let entered!: () => void;
  const enteredGate = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const hung = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hanging = {
    put: storage.put.bind(storage),
    open: storage.open.bind(storage),
    putStream: storage.putStream.bind(storage),
    delete: (key: string, options?: { signal?: AbortSignal }) => {
      if (key !== objectKey) return storage.delete(key, options);
      entered();
      return hung;
    },
  };
  const service = new PrivacyService(db.pool, hanging, store, {
    queue: { async deleteEvent() {} },
    hashingKey: db.config.hashingKey,
  });
  const job = await service.requestDeletion(f.actor, {
    kind: "visitor",
    id: f.visitor,
  });
  const tickDone = service.tick(db.jobs).then(
    () => "completed" as const,
    (error: unknown) => error,
  );
  await enteredGate;
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const stopDeadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("stop exceeded test deadline")),
        12_000,
      );
    });
    await expect(
      Promise.race([service.stop(), stopDeadline]),
    ).rejects.toMatchObject({
      name: "TimeoutError",
    });
    expect(Date.now() - started).toBeLessThan(12_000);
    expect(
      (
        await db.root.query("SELECT state FROM privacy_jobs WHERE id=$1", [
          job.id,
        ])
      ).rows[0].state,
    ).not.toBe("completed");
    expect(
      (
        await db.root.query(
          "SELECT object_key FROM attachment_objects WHERE attachment_id=$1",
          [aid],
        )
      ).rows.map((row) => row.object_key),
    ).toEqual([objectKey]);
    await expect(storage.open(objectKey)).resolves.toBeTruthy();
    await expect(tickDone).resolves.toMatchObject({ code: "RETRY_REQUIRED" });
  } finally {
    if (timer) clearTimeout(timer);
    release();
    await tickDone;
    await service.stop();
  }
}, 30_000);

test("workspace purge removes private admission and domain metadata before site foreign keys", async () => {
  const f = await fixture();
  await db.root.query(
    "INSERT INTO saas_origin_gates(workspace_id) VALUES($1)",
    [f.actor.workspaceId],
  );
  const origin = (
    await db.root.query(
      "INSERT INTO site_origins(workspace_id,site_id,origin) VALUES($1,$2,'https://purge.example.test') RETURNING id",
      [f.actor.workspaceId, f.site],
    )
  ).rows[0].id;
  await db.root.query(
    "INSERT INTO site_domain_challenges(id,workspace_id,site_id,origin_id,origin,method,token_hash,barrier_at,expires_at) VALUES($1,$2,$3,$4,'https://purge.example.test','dns',$5,now(),now()+interval '30 minutes')",
    [randomUUID(), f.actor.workspaceId, f.site, origin, "a".repeat(64)],
  );
  await db.root.query(
    "INSERT INTO abuse_subjects(workspace_id,scope,subject_key) VALUES($1,'conversation_visitor',$2)",
    [f.actor.workspaceId, `${f.site}:${f.visitor}`],
  );
  await db.root.query(
    "INSERT INTO abuse_hits(workspace_id,scope,subject_key) VALUES($1,'conversation_visitor',$2)",
    [f.actor.workspaceId, `${f.site}:${f.visitor}`],
  );
  await db.root.query(
    "INSERT INTO abuse_attempts(workspace_id,attempt_id,request_hash,action,site_id,visitor_id,allowed,reason,retry_after_seconds) VALUES($1,$2,$3,'conversation',$4,$5,true,'ok',0)",
    [f.actor.workspaceId, randomUUID(), "a".repeat(64), f.site, f.visitor],
  );
  const service = privacy();
  try {
    const job = await service.requestDeletion(f.actor, { kind: "workspace" });
    await untilDone(service, f.actor, job.id);
    for (const table of [
      "saas_origin_gates",
      "site_domain_challenges",
      "abuse_subjects",
      "abuse_hits",
      "abuse_attempts",
    ])
      expect(
        (
          await db.root.query(`SELECT 1 FROM ${table} WHERE workspace_id=$1`, [
            f.actor.workspaceId,
          ])
        ).rowCount,
      ).toBe(0);
  } finally {
    await service.stop();
  }
}, 60_000);
test("visitor purge removes that visitor's admission references and preserves sibling budgets", async () => {
  const f = await fixture();
  const other = randomUUID();
  for (const visitor of [f.visitor, other]) {
    await db.root.query(
      "INSERT INTO abuse_subjects(workspace_id,scope,subject_key) VALUES($1,'conversation_visitor',$2)",
      [f.actor.workspaceId, `${f.site}:${visitor}`],
    );
    await db.root.query(
      "INSERT INTO abuse_attempts(workspace_id,attempt_id,request_hash,action,site_id,visitor_id,allowed,reason,retry_after_seconds) VALUES($1,$2,$3,'conversation',$4,$5,true,'ok',0)",
      [f.actor.workspaceId, randomUUID(), "b".repeat(64), f.site, visitor],
    );
  }
  const service = privacy();
  try {
    const job = await service.requestDeletion(f.actor, {
      kind: "visitor",
      id: f.visitor,
    });
    await untilDone(service, f.actor, job.id);
    expect(
      (
        await db.root.query(
          "SELECT visitor_id FROM abuse_attempts WHERE workspace_id=$1",
          [f.actor.workspaceId],
        )
      ).rows,
    ).toEqual([{ visitor_id: other }]);
    expect(
      (
        await db.root.query(
          "SELECT subject_key FROM abuse_subjects WHERE workspace_id=$1",
          [f.actor.workspaceId],
        )
      ).rows,
    ).toEqual([{ subject_key: `${f.site}:${other}` }]);
  } finally {
    await service.stop();
  }
}, 60_000);
