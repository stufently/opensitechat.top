import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { KnowledgeGapsService } from "../../packages/domain/src/knowledge/gaps.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { handoffAutopilot } from "../../packages/domain/src/ai/autopilot.js";
import type { Member } from "../../packages/contracts/src/common.js";

const db = attachmentDatabase();
beforeAll(() => db.start());
afterAll(() => db.stop());
const gaps = new KnowledgeGapsService(db.pool);
async function fixture(actor?: Member) {
  actor ??= (await db.member()).actor;
  const site = await new WorkspacesService(db.pool).createSite(actor, {
    name: "Gaps",
    origin: "https://gaps.example.test",
  });
  return { actor, site };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function handoff(
  f: Fixture,
  body: string,
  reason = "NO_SOURCES",
  options: {
    provenance?: boolean;
    age?: number;
    execution?: "copilot" | "autopilot";
  } = {},
) {
  return withTenant(db.pool, f.actor.workspaceId, async (tx) => {
    const visitor = (
      await tx.query(
        "INSERT INTO visitors(workspace_id,site_id) VALUES($1,$2) RETURNING id",
        [f.actor.workspaceId, f.site.id],
      )
    ).rows[0].id;
    const conversation = (
      await tx.query(
        "INSERT INTO conversations(workspace_id,site_id,visitor_id,handling_mode,next_seq,last_public_seq) VALUES($1,$2,$3,'ai_active',5,1) RETURNING id",
        [f.actor.workspaceId, f.site.id, visitor],
      )
    ).rows[0].id;
    await tx.query(
      "INSERT INTO messages(workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id) VALUES($1,$2,$3,2,2,'visitor',$4,$5)",
      [f.actor.workspaceId, f.site.id, conversation, body, randomUUID()],
    );
    if (options.provenance !== false) {
      await tx.query(
        "INSERT INTO ai_runs(workspace_id,site_id,conversation_id,request_key,requested_by,provider,trigger_seq,handling_version,knowledge_version,execution_kind,state,error_code,handoff,finished_at) VALUES($1,$2,$3,$4,$5,'codex',2,1,1,$6,$7,$8,$9,now())",
        [
          f.actor.workspaceId,
          f.site.id,
          conversation,
          randomUUID(),
          f.actor.membershipId,
          options.execution ?? "autopilot",
          reason === "PROVIDER_HANDOFF" ? "succeeded" : "suppressed",
          reason === "PROVIDER_HANDOFF" ? null : reason,
          reason === "PROVIDER_HANDOFF",
        ],
      );
    }
    await handoffAutopilot(tx, conversation, reason);
    // A repeated retry does not generate another handoff event.
    await handoffAutopilot(tx, conversation, reason);
    if (options.age !== undefined) {
      await tx.query(
        "UPDATE conversation_events SET created_at=now()-$2::int*interval '1 day' WHERE conversation_id=$1",
        [conversation, options.age],
      );
      await tx.query(
        "UPDATE ai_runs SET finished_at=(SELECT created_at FROM conversation_events WHERE conversation_id=$1 AND type='conversation.handoff') WHERE conversation_id=$1",
        [conversation],
      );
    }
    return { visitor, conversation };
  });
}

// Omitting pre-event sequence/public filters would classify later/private material.
test("counts actual handoffs once using the last pre-event public visitor turn and returns safe aggregates", async () => {
  const f = await fixture();
  const first = await handoff(
    f,
    "Shipping for AliceSecretCanary alice@example.test +1 202 555 0113",
  );
  await withTenant(db.pool, f.actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO messages(workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,visibility,body,client_message_id) VALUES($1,$2,$3,1,1,'visitor','public','Account EarlierSecretCanary',$4),($1,$2,$3,3,NULL,'visitor','private','security PrivateSecretCanary',$5),($1,$2,$3,4,NULL,'agent','private','returns AgentSecretCanary',$6),($1,$2,$3,6,3,'visitor','public','invoice NewerSecretCanary',$7)",
      [
        f.actor.workspaceId,
        f.site.id,
        first.conversation,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
      ],
    );
  });
  await handoff(f, "Как оформить возврат товара?", "PROVIDER_HANDOFF");
  await handoff(f, "Something unknown UnknownSecretCanary");
  const result = await gaps.list(f.actor, f.site.id);
  expect(result).toEqual({
    window_days: 30,
    topics: [
      { topic: "shipping", count: 1 },
      { topic: "returns", count: 1 },
      { topic: "other", count: 1 },
    ],
    truncated: false,
  });
  const json = JSON.stringify(result);
  for (const secret of [
    "SecretCanary",
    "alice@example.test",
    "+1 202",
    first.visitor,
    first.conversation,
    f.actor.userId,
    f.actor.membershipId,
  ])
    expect(json).not.toContain(secret);
  expect(
    (
      await db.root.query(
        "SELECT count(*) FROM conversation_events WHERE conversation_id=$1 AND type='conversation.handoff'",
        [first.conversation],
      )
    ).rows[0].count,
  ).toBe("1");
});

// Missing reason/date/provenance filters leaks operational/manual handoffs into gaps.
test("excludes old, future, nonknowledge, manual, copilot and activation-only handoffs", async () => {
  const f = await fixture();
  await handoff(f, "Support hours?", "NO_SOURCES", { age: 29 });
  await handoff(f, "Invoice?", "PROVIDER_HANDOFF", { age: 31 });
  await handoff(f, "Shipping?", "NO_SOURCES", { age: -1 });
  for (const reason of ["TIMEOUT", "TAKEOVER", "BUDGET_EXCEEDED", "RATE_LIMIT"])
    await handoff(f, "Account?", reason);
  await handoff(f, "Shipping?", "NO_SOURCES", { provenance: false });
  await handoff(f, "Shipping?", "PROVIDER_HANDOFF", { execution: "copilot" });
  await withTenant(db.pool, f.actor.workspaceId, (tx) =>
    tx.query(
      "INSERT INTO ai_runs(workspace_id,site_id,request_key,requested_by,provider,trigger_seq,handling_version,knowledge_version,execution_kind,activation_question,state,handoff,finished_at) VALUES($1,$2,$3,$4,'codex',0,1,1,'activation','Shipping ActivationSecretCanary','succeeded',true,now())",
      [f.actor.workspaceId, f.site.id, randomUUID(), f.actor.membershipId],
    ),
  );
  expect(await gaps.list(f.actor, f.site.id)).toEqual({
    window_days: 30,
    topics: [{ topic: "support_hours", count: 1 }],
    truncated: false,
  });
});

// Missing live visitor boundaries resurrects text from deleted or blocked people.
test("excludes blocked and deleted visitors and events without a public visitor message", async () => {
  const f = await fixture();
  const blocked = await handoff(f, "Shipping?"),
    deleted = await handoff(f, "Returns?"),
    privateOnly = await handoff(f, "Invoice?");
  await db.root.query("UPDATE visitors SET blocked_at=now() WHERE id=$1", [
    blocked.visitor,
  ]);
  await db.root.query("UPDATE visitors SET deleted_at=now() WHERE id=$1", [
    deleted.visitor,
  ]);
  await db.root.query(
    "UPDATE messages SET visibility='private',public_seq=NULL WHERE conversation_id=$1",
    [privateOnly.conversation],
  );
  expect(await gaps.list(f.actor, f.site.id)).toEqual({
    window_days: 30,
    topics: [],
    truncated: false,
  });
});

// Trusting a stale role or actor workspace allows unauthorized aggregate reads.
test("requires a fresh Admin role and active membership, workspace and site", async () => {
  const f = await fixture();
  const admin = (await db.member("admin", f.actor.workspaceId)).actor;
  const agent = (await db.member("agent", f.actor.workspaceId)).actor;
  await handoff(f, "Security?");
  expect((await gaps.list(admin, f.site.id)).topics).toEqual([
    { topic: "security", count: 1 },
  ]);
  await expect(
    gaps.list({ ...agent, role: "admin" }, f.site.id),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await db.root.query("UPDATE memberships SET role='agent' WHERE id=$1", [
    admin.membershipId,
  ]);
  await expect(gaps.list(admin, f.site.id)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await db.root.query("UPDATE memberships SET state='suspended' WHERE id=$1", [
    admin.membershipId,
  ]);
  await expect(gaps.list(admin, f.site.id)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
    f.site.id,
  ]);
  await expect(gaps.list(f.actor, f.site.id)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await db.root.query("UPDATE sites SET state='active' WHERE id=$1", [
    f.site.id,
  ]);
  await db.root.query(
    "UPDATE workspaces SET lifecycle='deleting' WHERE id=$1",
    [f.actor.workspaceId],
  );
  await expect(gaps.list(f.actor, f.site.id)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

// RLS and site joins must prevent cross-site and cross-workspace counts.
test("isolates sites and rejects foreign or nonexistent sites under a real tenant role", async () => {
  const f = await fixture(),
    other = await fixture(f.actor),
    foreign = await fixture();
  await handoff(f, "Shipping?");
  await handoff(other, "Invoice?");
  await handoff(foreign, "Account?");
  expect((await gaps.list(f.actor, f.site.id)).topics).toEqual([
    { topic: "shipping", count: 1 },
  ]);
  expect((await gaps.list(f.actor, other.site.id)).topics).toEqual([
    { topic: "billing", count: 1 },
  ]);
  await expect(gaps.list(f.actor, foreign.site.id)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(gaps.list(f.actor, randomUUID())).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(
    gaps.list(
      { ...f.actor, workspaceId: foreign.actor.workspaceId },
      foreign.site.id,
    ),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});

// An unbounded query or ascending event order changes bounded counts or hides truncation.
test("counts only the 1000 latest eligible events and discloses truncation", async () => {
  const f = await fixture();
  const old = await handoff(f, "Shipping?", "NO_SOURCES", { age: 1 });
  await withTenant(db.pool, f.actor.workspaceId, async (tx) => {
    await tx.query(
      "INSERT INTO conversation_events(workspace_id,site_id,conversation_id,seq,public_seq,type,payload) SELECT $1,$2,$3,10+n,10+n,'conversation.handoff','{\"reason\":\"NO_SOURCES\"}'::jsonb FROM generate_series(1,1000) n",
      [f.actor.workspaceId, f.site.id, old.conversation],
    );
    await tx.query(
      "INSERT INTO messages(workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id) VALUES($1,$2,$3,7,7,'visitor','Invoice recent', $4)",
      [f.actor.workspaceId, f.site.id, old.conversation, randomUUID()],
    );
    await tx.query(
      "INSERT INTO ai_runs(workspace_id,site_id,conversation_id,request_key,requested_by,provider,trigger_seq,handling_version,knowledge_version,execution_kind,state,error_code,finished_at) VALUES($1,$2,$3,$4,$5,'codex',7,1,1,'autopilot','suppressed','NO_SOURCES',now())",
      [
        f.actor.workspaceId,
        f.site.id,
        old.conversation,
        randomUUID(),
        f.actor.membershipId,
      ],
    );
  });
  expect(await gaps.list(f.actor, f.site.id)).toEqual({
    window_days: 30,
    topics: [{ topic: "billing", count: 1000 }],
    truncated: true,
  });
});
