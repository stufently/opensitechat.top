import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { withTenant } from "../../../packages/db/src/tenant-transaction.js";
import { attachmentDatabase } from "../helpers/database.js";

type Db = ReturnType<typeof attachmentDatabase>;
async function fixture(db: Db) {
  const actor = (await db.member()).actor;
  const graph = await withTenant(db.pool, actor.workspaceId, async (tx) => {
    const w = actor.workspaceId;
    const site = (
      await tx.query(
        "INSERT INTO sites(workspace_id,name)VALUES($1,'background')RETURNING id",
        [w],
      )
    ).rows[0].id;
    const visitor = (
      await tx.query(
        "INSERT INTO visitors(workspace_id,site_id)VALUES($1,$2)RETURNING id",
        [w, site],
      )
    ).rows[0].id;
    const conversation = (
      await tx.query(
        "INSERT INTO conversations(workspace_id,site_id,visitor_id)VALUES($1,$2,$3)RETURNING id",
        [w, site, visitor],
      )
    ).rows[0].id;
    const event = (
      await tx.query(
        "INSERT INTO conversation_events(workspace_id,site_id,conversation_id,seq,public_seq,type)VALUES($1,$2,$3,1,1,'conversation.assigned')RETURNING id",
        [w, site, conversation],
      )
    ).rows[0].id;
    await tx.query(
      "INSERT INTO outbox_events(id,workspace_id,aggregate_id,event_type,dedupe_key)VALUES($1::uuid,$2,$3,'conversation.assigned',$1::uuid::text)",
      [event, w, conversation],
    );
    const notification = (
      await tx.query(
        "INSERT INTO notification_deliveries(workspace_id,event_id,conversation_id,site_id,membership_id,channel,event_type)VALUES($1,$2,$3,$4,$5,'email','conversation.assigned')RETURNING id",
        [w, event, conversation, site, actor.membershipId],
      )
    ).rows[0].id;
    const endpoint = (
      await tx.query(
        "INSERT INTO webhook_endpoints(workspace_id,url,event_types,sealed_secret)VALUES($1,'https://public.example.test/hook',ARRAY['conversation.assigned'],'opaque unused test value')RETURNING id",
        [w],
      )
    ).rows[0].id;
    const webhookEvent = (
      await tx.query(
        "INSERT INTO webhook_events(workspace_id,canonical_event_id,event_type,occurred_at)VALUES($1,$2,'conversation.assigned',now())RETURNING id",
        [w, event],
      )
    ).rows[0].id;
    const webhook = (
      await tx.query(
        "INSERT INTO webhook_deliveries(workspace_id,event_id,endpoint_id,endpoint_version)VALUES($1,$2,$3,1)RETURNING id",
        [w, webhookEvent, endpoint],
      )
    ).rows[0].id;
    const ai = (
      await tx.query(
        "INSERT INTO ai_runs(workspace_id,site_id,conversation_id,request_key,requested_by,provider,trigger_seq,handling_version,knowledge_version)VALUES($1,$2,$3,$4,$5,'codex',1,1,1)RETURNING id",
        [w, site, conversation, randomUUID(), actor.membershipId],
      )
    ).rows[0].id;
    return { notification, webhook, ai };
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
  return { actor, gate, fence, ...graph };
}

test("AI admission refuses fenced source without claiming a slot and another workspace runs", async () => {
  const db = attachmentDatabase();
  try {
    await db.start();
    const source = await fixture(db),
      other = await fixture(db);
    await source.fence();
    const claim = (f: typeof source) =>
      withTenant(
        db.pool,
        f.actor.workspaceId,
        async (tx) =>
          (await tx.query("SELECT claim_ai_execution($1::uuid) AS ok", [f.ai]))
            .rows[0].ok,
      );
    expect(await claim(source)).toBe(false);
    expect(await claim(other)).toBe(true);
    expect(
      (
        await db.root.query(
          "SELECT count(*)::int AS n FROM ai_execution_slots WHERE workspace_id=$1",
          [source.actor.workspaceId],
        )
      ).rows[0].n,
    ).toBe(0);
  } finally {
    await db.stop();
  }
}, 30_000);

test("notification and webhook schedulers skip fenced source queues without starving another workspace", async () => {
  const db = attachmentDatabase();
  try {
    await db.start();
    const source = await fixture(db),
      other = await fixture(db);
    await source.fence();
    const notification = (
      await db.jobs.query("SELECT * FROM claim_notification_job()")
    ).rows;
    expect(notification).toHaveLength(1);
    expect(notification[0].workspace_id).toBe(other.actor.workspaceId);
    expect(notification[0].job_id).toBe(other.notification);
    const webhook = (
      await db.jobs.query("SELECT * FROM claim_webhook_delivery()")
    ).rows;
    expect(webhook).toHaveLength(1);
    expect(webhook[0].workspace_id).toBe(other.actor.workspaceId);
    expect(webhook[0].delivery_id).toBe(other.webhook);
  } finally {
    await db.stop();
  }
}, 30_000);

test("already-claimed external delivery cannot begin a new network effect after source fence", async () => {
  const db = attachmentDatabase();
  try {
    await db.start();
    const source = await fixture(db);
    const claim = (
      await db.jobs.query("SELECT * FROM claim_webhook_delivery()")
    ).rows[0];
    expect(claim.delivery_id).toBe(source.webhook);
    await source.fence();
    const e = (
      await db.root.query(
        "SELECT event_id FROM webhook_deliveries WHERE id=$1",
        [source.webhook],
      )
    ).rows[0].event_id;
    await expect(
      withTenant(db.pool, source.actor.workspaceId, (tx) =>
        tx.query(
          "INSERT INTO webhook_journal(workspace_id,delivery_id,event_id,fence,attempt,state)VALUES($1,$2,$3,$4,1,'started')",
          [source.actor.workspaceId, source.webhook, e, claim.fence],
        ),
      ),
    ).rejects.toMatchObject({ code: "55000" });
  } finally {
    await db.stop();
  }
}, 30_000);
