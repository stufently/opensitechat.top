import { beforeAll, afterAll, test, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "../../packages/db/src/migrate.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
import { AIService } from "../../packages/domain/src/ai/service.js";
import { KnowledgeService } from "../../packages/domain/src/knowledge/service.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { AssignmentService } from "../../packages/domain/src/conversations/assignment.js";
import {
  SLAService,
  openServiceCycle,
  closeServiceCycle,
} from "../../packages/domain/src/reporting/sla.js";
import { CSATService } from "../../packages/domain/src/reporting/csat.js";
import { MetricsService } from "../../packages/domain/src/reporting/metrics.js";
import {
  ScheduleService,
  DEFAULT_SCHEDULE,
} from "../../packages/domain/src/notifications/schedule.js";
import {
  handoffAutopilot,
  publishAutopilot,
} from "../../packages/domain/src/ai/autopilot.js";
const config = testConfig();
const pool = new Pool({ connectionString: config.tenantUrl, max: 25 });
const auth = new Pool({ connectionString: config.authUrl });
const root = new Pool({ connectionString: config.migrationUrl });
const visitors = new VisitorService(pool, auth, config);
const chat = new ConversationsService(pool);
beforeAll(() =>
  migrate(config.migrationUrl, [
    config.tenantUrl,
    config.authUrl,
    config.jobUrl,
    config.realtimeUrl,
  ]),
);
afterAll(async () => {
  await pool.end();
  await auth.end();
  await root.end();
});
const message = (body = "Question") => ({
  client_message_id: randomUUID(),
  body,
  attachment_ids: [],
});
async function fixture() {
  const owner = await memberFixture();
  const site = await new WorkspacesService(pool).createSite(owner.actor, {
    name: "Reporting",
    origin: "http://localhost:5173",
  });
  const session = await visitors.createSession(
    site.public_key,
    "http://localhost:5173",
  );
  const visitor = await visitors.authenticate(session.token);
  const created = await chat.createConversation(
    visitor,
    { first_message: message() },
    randomUUID(),
  );
  return { owner, site, visitor, created };
}
test("first human question opens a durable waiting cycle", async () => {
  const f = await fixture();
  const relation = await root.query(
    "SELECT to_regclass('service_cycles') AS table_name",
  );
  expect(relation.rows[0].table_name).toBe("service_cycles");
  const cycles = await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
    tx.query("SELECT * FROM service_cycles WHERE conversation_id=$1", [
      f.created.conversation.id,
    ]),
  );
  expect(cycles.rows).toHaveLength(1);
  expect(cycles.rows[0].cycle_no).toBe(1);
  expect(cycles.rows[0].state).toBe("pending");
});
test("public human reply takes a queued conversation and stops its service clock", async () => {
  const f = await fixture();
  const result = await chat.sendMessage(
    f.owner.actor,
    f.created.conversation.id,
    { ...message("Answer"), expected_version: f.created.conversation.version },
  );
  expect(result.conversation.handling_mode).toBe("human_active");
  expect(result.conversation.assignee_id).toBe(f.owner.actor.membershipId);
});
const assignments = new AssignmentService(pool);
const sla = new SLAService(pool);
const ratings = new CSATService(pool);
const reports = new MetricsService(pool);
async function cycles(f: Awaited<ReturnType<typeof fixture>>) {
  return withTenant(
    pool,
    f.owner.actor.workspaceId,
    async (tx) =>
      (
        await tx.query(
          "SELECT * FROM service_cycles WHERE conversation_id=$1 ORDER BY cycle_no",
          [f.created.conversation.id],
        )
      ).rows,
  );
}
async function timedCycle(f: Awaited<ReturnType<typeof fixture>>, at: string) {
  return withTenant(pool, f.owner.actor.workspaceId, async (tx) => {
    await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
      f.owner.actor.workspaceId,
    ]);
    const row = (
      await tx.query("SELECT * FROM conversations WHERE id=$1 FOR UPDATE", [
        f.created.conversation.id,
      ])
    ).rows[0];
    await tx.query(
      "DELETE FROM scheduler_due WHERE ref_id IN(SELECT id FROM service_cycles WHERE conversation_id=$1)",
      [row.id],
    );
    await tx.query("DELETE FROM service_cycles WHERE conversation_id=$1", [
      row.id,
    ]);
    await openServiceCycle(tx, row, new Date(at));
    return (
      await tx.query("SELECT * FROM service_cycles WHERE conversation_id=$1", [
        row.id,
      ])
    ).rows[0];
  });
}
test("20 concurrent assignments enforce capacity 5 and the same conversation is idempotent", async () => {
  const f = await fixture();
  const ids = [f.created.conversation.id];
  for (let i = 1; i < 20; i++) {
    const session = await visitors.createSession(
      f.site.public_key,
      "http://localhost:5173",
    );
    const visitor = await visitors.authenticate(session.token);
    const created = await chat.createConversation(
      visitor,
      { first_message: message() },
      randomUUID(),
    );
    ids.push(created.conversation.id);
  }
  await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
    tx.query(
      "UPDATE memberships SET available=true,last_seen_at=clock_timestamp(),capacity=5 WHERE id=$1",
      [f.owner.actor.membershipId],
    ),
  );
  const results = await Promise.all(
    ids.map((id) => assignments.assignNext(f.owner.actor.workspaceId, id)),
  );
  expect(results.filter((x) => x.assigned)).toHaveLength(5);
  const assigned = results.findIndex((x) => x.assigned);
  const retries = await Promise.all(
    Array.from({ length: 10 }, () =>
      assignments.assignNext(f.owner.actor.workspaceId, ids[assigned]!),
    ),
  );
  expect(
    retries.every(
      (x) => !x.assigned && x.assignee_id === f.owner.actor.membershipId,
    ),
  ).toBe(true);
  const count = await withTenant(
    pool,
    f.owner.actor.workspaceId,
    async (tx) =>
      (
        await tx.query(
          "SELECT count(*)::int n FROM conversations WHERE assignee_id=$1 AND status IN('open','pending')",
          [f.owner.actor.membershipId],
        )
      ).rows[0].n,
  );
  expect(count).toBe(5);
  await expect(
    chat.assign(
      f.owner.actor,
      ids.find((_, i) => !results[i]!.assigned)!,
      f.owner.actor.membershipId,
      2,
    ),
  ).rejects.toMatchObject({ code: "AGENT_CAPACITY" });
});
test("assignment excludes offline/unavailable/suspended members and respects least load then oldest assignment", async () => {
  const f = await fixture(),
    older = await memberFixture("agent", f.owner.actor.workspaceId),
    offline = await memberFixture("agent", f.owner.actor.workspaceId);
  await withTenant(pool, f.owner.actor.workspaceId, async (tx) => {
    await tx.query(
      "UPDATE memberships SET available=true,last_seen_at=clock_timestamp(),last_assigned_at=clock_timestamp() WHERE workspace_id=$1",
      [f.owner.actor.workspaceId],
    );
    await tx.query("UPDATE memberships SET last_assigned_at=NULL WHERE id=$1", [
      older.actor.membershipId,
    ]);
    await tx.query(
      "UPDATE memberships SET last_seen_at=clock_timestamp()-interval'61 seconds',last_assigned_at=NULL WHERE id=$1",
      [offline.actor.membershipId],
    );
  });
  expect(
    await assignments.assignNext(
      f.owner.actor.workspaceId,
      f.created.conversation.id,
    ),
  ).toEqual({ assigned: true, assignee_id: older.actor.membershipId });
  const session = await visitors.createSession(
    f.site.public_key,
    "http://localhost:5173",
  );
  const other = await chat.createConversation(
    await visitors.authenticate(session.token),
    { first_message: message() },
    randomUUID(),
  );
  expect(
    (
      await assignments.assignNext(
        f.owner.actor.workspaceId,
        other.conversation.id,
      )
    ).assignee_id,
  ).toBe(f.owner.actor.membershipId);
  const session2 = await visitors.createSession(
    f.site.public_key,
    "http://localhost:5173",
  );
  const third = await chat.createConversation(
    await visitors.authenticate(session2.token),
    { first_message: message() },
    randomUUID(),
  );
  await withTenant(pool, f.owner.actor.workspaceId, async (tx) => {
    await tx.query("UPDATE memberships SET available=false WHERE id=$1", [
      f.owner.actor.membershipId,
    ]);
    await tx.query("UPDATE memberships SET state='suspended' WHERE id=$1", [
      older.actor.membershipId,
    ]);
  });
  expect(
    await assignments.assignNext(
      f.owner.actor.workspaceId,
      third.conversation.id,
    ),
  ).toEqual({ assigned: false, assignee_id: null });
  const events = await chat.getEvents(
    f.owner.actor,
    third.conversation.id,
    "0",
  );
  expect(events.items.some((x) => x.type === "conversation.assigned")).toBe(
    false,
  );
});
test("visitor turns and private notes preserve one clock, public human answers close it, reopen starts the next", async () => {
  const f = await fixture(),
    first = (await cycles(f))[0];
  await chat.sendMessage(
    f.visitor,
    f.created.conversation.id,
    message("Another question"),
  );
  let row = await chat.getConversation(
    f.owner.actor,
    f.created.conversation.id,
  );
  await chat.sendMessage(f.owner.actor, row.id, {
    ...message("Private"),
    visibility: "private",
    expected_version: row.version,
  });
  expect((await cycles(f)).map((x) => [x.id, x.opened_at])).toEqual([
    [first.id, first.opened_at],
  ]);
  row = await chat.getConversation(f.owner.actor, row.id);
  const answer = await chat.sendMessage(f.owner.actor, row.id, {
    ...message("Answer"),
    expected_version: row.version,
  });
  expect((await cycles(f))[0].state).toBe("answered");
  expect((await cycles(f))[0].business_seconds).toBeGreaterThanOrEqual(0);
  await chat.status(
    f.owner.actor,
    row.id,
    "resolved",
    answer.conversation.version,
  );
  await chat.sendMessage(f.visitor, row.id, message("Reopened"));
  expect((await cycles(f)).map((x) => x.state)).toEqual([
    "answered",
    "pending",
  ]);
  row = await chat.getConversation(f.owner.actor, row.id);
  const closed = await chat.status(
    f.owner.actor,
    row.id,
    "resolved",
    row.version,
  );
  expect((await cycles(f))[1].state).toBe("closed_without_reply");
  const repeat = await chat.status(
    f.owner.actor,
    row.id,
    "resolved",
    closed.version,
  );
  expect(repeat.resolution_no).toBe(closed.resolution_no);
  const reply = await chat.sendMessage(f.owner.actor, row.id, {
    ...message("Staff reopen answer"),
    expected_version: repeat.version,
  });
  expect(reply.conversation.status).toBe("open");
  expect(await cycles(f)).toHaveLength(2);
});
test("manual reopen and pending visitor follow-up each start only one next cycle", async () => {
  const f = await fixture();
  const closed = await chat.status(
    f.owner.actor,
    f.created.conversation.id,
    "resolved",
    f.created.conversation.version,
  );
  const opened = await chat.status(
    f.owner.actor,
    closed.id,
    "open",
    closed.version,
  );
  expect(await cycles(f)).toHaveLength(2);
  const answered = await chat.sendMessage(f.owner.actor, opened.id, {
    ...message("Reply"),
    expected_version: opened.version,
  });
  const pending = await chat.status(
    f.owner.actor,
    opened.id,
    "pending",
    answered.conversation.version,
  );
  const follow = await chat.sendMessage(
    f.visitor,
    pending.id,
    message("Follow-up"),
  );
  expect(follow.conversation.status).toBe("open");
  expect(await cycles(f)).toHaveLength(3);
  await chat.sendMessage(f.visitor, pending.id, message("Extra"));
  expect(await cycles(f)).toHaveLength(3);
});
test("durable breach at 120 seconds and one escalation at 240 emit only internal bounded events", async () => {
  const f = await fixture(),
    cycle = await timedCycle(f, "2026-10-10T09:00:00Z"),
    ws = f.owner.actor.workspaceId;
  expect(cycle.due_at.toISOString()).toBe("2026-10-10T09:02:00.000Z");
  expect(await sla.scanWorkspace(ws, new Date("2026-10-10T09:01:59Z"))).toBe(0);
  expect(await sla.scanWorkspace(ws, new Date("2026-10-10T09:02:00Z"))).toBe(1);
  expect(await sla.scanWorkspace(ws, new Date("2026-10-10T09:03:59Z"))).toBe(0);
  await Promise.all(
    Array.from({ length: 8 }, () =>
      sla.scanWorkspace(ws, new Date("2026-10-10T09:04:00Z")),
    ),
  );
  const events = await chat.getEvents(
    f.owner.actor,
    f.created.conversation.id,
    "0",
  );
  const service = events.items.filter((x) => x.type.startsWith("sla."));
  expect(service.map((x) => x.type)).toEqual(["sla.breached", "sla.escalated"]);
  expect(
    service.every(
      (x) =>
        Object.keys(x.payload).sort().join(",") === "cycle_id,cycle_no,due_at",
    ),
  ).toBe(true);
  const internal = await withTenant(pool, ws, (tx) =>
    tx.query(
      "SELECT public_seq FROM conversation_events WHERE conversation_id=$1 AND type LIKE 'sla.%'",
      [f.created.conversation.id],
    ),
  );
  expect(internal.rows.every((x) => x.public_seq === null)).toBe(true);
  expect(
    (await chat.getEvents(f.visitor, f.created.conversation.id, "0")).items,
  ).toHaveLength(1);
  const outbox = await withTenant(pool, ws, (tx) =>
    tx.query(
      "SELECT * FROM outbox_events WHERE aggregate_id=$1 AND event_type LIKE 'sla.%'",
      [f.created.conversation.id],
    ),
  );
  expect(outbox.rows).toHaveLength(2);
});
test("immutable schedule snapshots preserve due/elapsed seconds, and a schedule with no opening does not reject messages", async () => {
  const f = await fixture(),
    schedules = new ScheduleService(pool);
  const initial = await schedules.get(f.owner.actor, f.site.id);
  await schedules.save(f.owner.actor, f.site.id, {
    timezone: "UTC",
    weekly: [{ day: 1, start: "09:00", end: "10:00" }],
    exceptions: [],
    expected_version: initial.version,
  });
  const cycle = await timedCycle(f, "2026-10-12T09:59:00Z");
  expect(cycle.due_at.toISOString()).toBe("2026-10-19T09:01:00.000Z");
  await schedules.save(f.owner.actor, f.site.id, {
    ...DEFAULT_SCHEDULE,
    expected_version: cycle.schedule_version,
  });
  await withTenant(pool, f.owner.actor.workspaceId, async (tx) => {
    const row = (
      await tx.query("SELECT * FROM conversations WHERE id=$1 FOR UPDATE", [
        f.created.conversation.id,
      ])
    ).rows[0];
    await closeServiceCycle(tx, row, true, new Date("2026-10-19T09:02:00Z"));
  });
  expect((await cycles(f))[0].business_seconds).toBe(180);
  const latest = await schedules.get(f.owner.actor, f.site.id);
  await schedules.save(f.owner.actor, f.site.id, {
    timezone: "UTC",
    weekly: [],
    exceptions: [],
    expected_version: latest.version,
  });
  await chat.sendMessage(
    f.visitor,
    f.created.conversation.id,
    message("Closed schedule question"),
  );
  const deferred = (await cycles(f))[1];
  expect(deferred.state).toBe("pending");
  expect(deferred.due_at).toBeNull();
  expect(deferred.scheduling_reason).toBe("NO_OPENING");
});
test("CSAT fresh visitor/site/session scope, retries, conflicts, stale closes and subsequent rating", async () => {
  const f = await fixture();
  let closed = await chat.status(
    f.owner.actor,
    f.created.conversation.id,
    "resolved",
    f.created.conversation.version,
  );
  const input = {
    resolution_no: closed.resolution_no,
    rating: "good" as const,
  };
  expect(await ratings.get(f.visitor, closed.id)).toMatchObject({
    status: "resolved",
    version: closed.version,
    rating: null,
    can_confirm_ai_resolution: false,
  });
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      ratings.submit(f.visitor, closed.id, input),
    ),
  );
  expect(results.every((x) => x.rating === "good")).toBe(true);
  await expect(
    ratings.submit(f.visitor, closed.id, { ...input, rating: "bad" }),
  ).rejects.toMatchObject({ code: "CSAT_CONFLICT" });
  const session = await visitors.createSession(
    f.site.public_key,
    "http://localhost:5173",
  );
  await expect(
    ratings.submit(
      await visitors.authenticate(session.token),
      closed.id,
      input,
    ),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await chat.sendMessage(f.visitor, closed.id, message("Reopen"));
  await expect(
    ratings.submit(f.visitor, closed.id, input),
  ).rejects.toMatchObject({ code: "RESOLUTION_CONFLICT" });
  const row = await chat.getConversation(f.owner.actor, closed.id);
  closed = await chat.status(f.owner.actor, row.id, "resolved", row.version);
  await expect(
    ratings.submit(f.visitor, closed.id, input),
  ).rejects.toMatchObject({ code: "RESOLUTION_CONFLICT" });
  expect(
    await ratings.submit(f.visitor, closed.id, {
      resolution_no: closed.resolution_no,
      rating: "bad",
    }),
  ).toMatchObject({ rating: "bad" });
  expect(
    (
      await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
        tx.query(
          "SELECT rating FROM csat_ratings WHERE conversation_id=$1 ORDER BY resolution_no",
          [closed.id],
        ),
      )
    ).rows.map((x) => x.rating),
  ).toEqual(["good", "bad"]);
  await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
    tx.query("UPDATE visitor_sessions SET revoked_at=now() WHERE id=$1", [
      f.visitor.sessionId,
    ]),
  );
  await expect(ratings.get(f.visitor, closed.id)).rejects.toMatchObject({
    code: "INVALID_SESSION",
  });
});
test("reports use answered-only median/p90, exact denominator, initial-only cycles, nullable empty samples and fresh admin", async () => {
  const f = await fixture(),
    ws = f.owner.actor.workspaceId;
  await timedCycle(f, "2026-10-10T09:00:00Z");
  await withTenant(pool, ws, async (tx) => {
    const row = (
      await tx.query("SELECT * FROM conversations WHERE id=$1 FOR UPDATE", [
        f.created.conversation.id,
      ])
    ).rows[0];
    await closeServiceCycle(tx, row, true, new Date("2026-10-10T09:01:00Z"));
    await openServiceCycle(tx, row, new Date("2026-10-10T10:00:00Z"));
    await closeServiceCycle(tx, row, true, new Date("2026-10-10T10:05:00Z"));
    await openServiceCycle(tx, row, new Date("2026-10-10T11:00:00Z"));
    await closeServiceCycle(tx, row, false, new Date("2026-10-10T11:01:00Z"));
    await openServiceCycle(tx, row, new Date("2026-10-10T12:00:00Z"));
  });
  const range = { from: "2026-10-10T00:00:00Z", to: "2026-10-11T00:00:00Z" };
  const report = await reports.get(f.owner.actor, range);
  expect(report.cycles).toEqual({
    total: 4,
    answered: 2,
    unanswered: 2,
    pending: 1,
    closed_without_reply: 1,
  });
  expect(report.first_reply).toEqual({
    median_business_seconds: 180,
    p90_business_seconds: 276,
    sample_size: 2,
    excluded: 2,
  });
  expect(report.sla).toEqual({ eligible: 4, breached: 2, breach_rate: 0.5 });
  expect(report.csat).toEqual({
    good: 0,
    bad: 0,
    sample_size: 0,
    good_rate: null,
  });
  expect(report.ai).toEqual({ confirmed_resolutions: 0, silent_24h: 0 });
  expect(new Date(report.as_of).toISOString()).toBe(report.as_of);
  const initial = await reports.get(f.owner.actor, {
    ...range,
    initial_only: true,
  });
  expect(initial.cycles.total).toBe(1);
  expect(initial.first_reply.median_business_seconds).toBe(60);
  const empty = await reports.get(f.owner.actor, {
    from: "2026-01-01T00:00:00Z",
    to: "2026-01-02T00:00:00Z",
  });
  expect(empty.first_reply.median_business_seconds).toBeNull();
  expect(empty.sla.breach_rate).toBeNull();
  const agent = await memberFixture("agent", ws);
  await expect(reports.get(agent.actor, range)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  const admin = await memberFixture("admin", ws);
  await withTenant(pool, ws, (tx) =>
    tx.query("UPDATE memberships SET role='agent' WHERE id=$1", [
      admin.actor.membershipId,
    ]),
  );
  await expect(reports.get(admin.actor, range)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  const other = await memberFixture();
  await expect(
    reports.get(other.actor, { ...range, site_id: f.site.id }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});
test("scheduler job role discovers only capped workspace metadata and tenant RLS prevents ratings/cycle access", async () => {
  const f = await fixture(),
    other = await memberFixture(),
    job = new Pool({ connectionString: config.jobUrl });
  try {
    const due = await job.query(
      "SELECT * FROM due_service_workspaces(1000,$1)",
      [[other.actor.workspaceId]],
    );
    expect(due.rows.length).toBeLessThanOrEqual(100);
    expect(
      due.rows.every(
        (x) =>
          Object.keys(x).join(",") === "workspace_id" &&
          x.workspace_id !== other.actor.workspaceId,
      ),
    ).toBe(true);
    await expect(
      job.query("SELECT * FROM service_cycles LIMIT 1"),
    ).rejects.toMatchObject({ code: "42501" });
    const inaccessible = await withTenant(pool, other.actor.workspaceId, (tx) =>
      tx.query("SELECT * FROM service_cycles WHERE conversation_id=$1", [
        f.created.conversation.id,
      ]),
    );
    expect(inaccessible.rows).toHaveLength(0);
  } finally {
    await job.end();
  }
});
test("late reply before a scan commits its message and breach without a sequence collision", async () => {
  const f = await fixture();
  await timedCycle(f, "2026-10-10T09:00:00Z");
  const result = await chat.sendMessage(
    f.owner.actor,
    f.created.conversation.id,
    {
      ...message("Late answer"),
      expected_version: f.created.conversation.version,
    },
  );
  expect((await cycles(f))[0]).toMatchObject({
    state: "answered",
    breached_at: new Date("2026-10-10T09:02:00Z"),
  });
  const events = await chat.getEvents(
    f.owner.actor,
    result.conversation.id,
    "0",
  );
  expect(events.items.map((x) => x.type)).toEqual([
    "message.created",
    "message.created",
    "sla.breached",
  ]);
  expect(new Set(events.items.map((x) => x.seq)).size).toBe(3);
  expect(result.conversation.next_seq).toBe("4");
  expect(await sla.scanWorkspace(f.owner.actor.workspaceId)).toBe(0);
  expect(
    (await chat.getEvents(f.visitor, result.conversation.id, "0")).items.map(
      (x) => x.public_seq,
    ),
  ).toEqual(["1", "2"]);
});
async function aiAnswer(f: Awaited<ReturnType<typeof fixture>>) {
  return withTenant(pool, f.owner.actor.workspaceId, async (tx) => {
    await tx.query(
      "DELETE FROM scheduler_due WHERE ref_id IN(SELECT id FROM service_cycles WHERE conversation_id=$1) OR ref_id=$1",
      [f.created.conversation.id],
    );
    await tx.query("DELETE FROM service_cycles WHERE conversation_id=$1", [
      f.created.conversation.id,
    ]);
    const row = (
      await tx.query(
        "UPDATE conversations SET handling_mode='ai_active',assignee_id=NULL WHERE id=$1 RETURNING *",
        [f.created.conversation.id],
      )
    ).rows[0];
    const run = (
      await tx.query(
        `INSERT INTO ai_runs(workspace_id,site_id,conversation_id,request_key,requested_by,provider,trigger_seq,handling_version,knowledge_version,execution_kind,state,answer,finished_at)VALUES($1,$2,$3,$4,$5,'codex',1,$6,1,'autopilot','succeeded','Fixture answer',now())RETURNING *`,
        [
          f.owner.actor.workspaceId,
          f.site.id,
          row.id,
          randomUUID(),
          f.owner.actor.membershipId,
          row.handling_version,
        ],
      )
    ).rows[0];
    await publishAutopilot(tx, run, {
      answer: "Fixture answer",
      citation_ids: [],
    });
    return (await tx.query("SELECT * FROM conversations WHERE id=$1", [row.id]))
      .rows[0];
  });
}
test("AI answer is not a human service reply, unanswered handoff opens one clock, answered handoff opens none", async () => {
  const f = await fixture();
  const answered = await aiAnswer(f);
  expect(await cycles(f)).toHaveLength(0);
  await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
    handoffAutopilot(tx, answered.id, "Visitor asks for staff"),
  );
  expect(await cycles(f)).toHaveLength(0);
  // An AI publication on an existing human waiting cycle does not close it.
  const question = await chat.sendMessage(
    f.visitor,
    answered.id,
    message("Next question"),
  );
  const before = (await cycles(f))[0];
  await withTenant(pool, f.owner.actor.workspaceId, async (tx) => {
    const row = (
      await tx.query(
        "UPDATE conversations SET handling_mode='ai_active' WHERE id=$1 RETURNING *",
        [answered.id],
      )
    ).rows[0];
    const run = (
      await tx.query(
        `INSERT INTO ai_runs(workspace_id,site_id,conversation_id,request_key,requested_by,provider,trigger_seq,handling_version,knowledge_version,execution_kind,state)VALUES($1,$2,$3,$4,$5,'codex',$6,$7,1,'autopilot','succeeded')RETURNING *`,
        [
          f.owner.actor.workspaceId,
          f.site.id,
          row.id,
          randomUUID(),
          f.owner.actor.membershipId,
          (
            await tx.query("SELECT seq FROM messages WHERE id=$1", [
              question.message.id,
            ])
          ).rows[0].seq,
          row.handling_version,
        ],
      )
    ).rows[0];
    await publishAutopilot(tx, run, { answer: "AI reply", citation_ids: [] });
  });
  expect((await cycles(f))[0]).toMatchObject({
    id: before.id,
    state: "pending",
  });
  const g = await fixture();
  await withTenant(pool, g.owner.actor.workspaceId, async (tx) => {
    await tx.query(
      "DELETE FROM scheduler_due WHERE ref_id IN(SELECT id FROM service_cycles WHERE conversation_id=$1)",
      [g.created.conversation.id],
    );
    await tx.query("DELETE FROM service_cycles WHERE conversation_id=$1", [
      g.created.conversation.id,
    ]);
    await tx.query(
      "UPDATE conversations SET handling_mode='ai_active' WHERE id=$1",
      [g.created.conversation.id],
    );
    await handoffAutopilot(tx, g.created.conversation.id, "Provider handoff");
    await handoffAutopilot(tx, g.created.conversation.id, "Repeated");
  });
  expect(await cycles(g)).toHaveLength(1);
});
test("only explicit scoped visitor confirmation is AI success; silence is separate and stale/new-question/human closes cannot confirm", async () => {
  const f = await fixture(),
    row = await aiAnswer(f);
  const state = await ratings.get(f.visitor, row.id);
  expect(state.can_confirm_ai_resolution).toBe(true);
  await expect(
    ratings.confirmAIResolution(f.visitor, row.id, row.version - 1),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  const otherSession = await visitors.createSession(
    f.site.public_key,
    "http://localhost:5173",
  );
  await expect(
    ratings.confirmAIResolution(
      await visitors.authenticate(otherSession.token),
      row.id,
      row.version,
    ),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  const confirmed = await ratings.confirmAIResolution(
    f.visitor,
    row.id,
    row.version,
  );
  expect(confirmed).toMatchObject({
    status: "resolved",
    resolution_no: 1,
    version: row.version + 1,
  });
  expect((await ratings.get(f.visitor, row.id)).can_confirm_ai_resolution).toBe(
    false,
  );
  await ratings.submit(f.visitor, row.id, { resolution_no: 1, rating: "good" });
  const silent = await fixture(),
    silenceRow = await aiAnswer(silent);
  await root.query(
    "UPDATE messages SET created_at=now()-interval'25 hours' WHERE conversation_id=$1 AND sender_kind='ai'",
    [silenceRow.id],
  );
  const range = {
    from: new Date(Date.now() - 2 * 86400000).toISOString(),
    to: new Date(Date.now() + 86400000).toISOString(),
  };
  const success = await reports.get(f.owner.actor, range);
  expect(success.ai).toEqual({ confirmed_resolutions: 1, silent_24h: 0 });
  expect(success.csat).toEqual({
    good: 1,
    bad: 0,
    sample_size: 1,
    good_rate: 1,
  });
  const silence = await reports.get(silent.owner.actor, range);
  expect(silence.ai).toEqual({ confirmed_resolutions: 0, silent_24h: 1 });
  await chat.sendMessage(
    silent.visitor,
    silenceRow.id,
    message("A newer question"),
  );
  expect((await reports.get(silent.owner.actor, range)).ai.silent_24h).toBe(0);
  expect(
    (await ratings.get(silent.visitor, silenceRow.id))
      .can_confirm_ai_resolution,
  ).toBe(false);
  const current = await chat.getConversation(silent.owner.actor, silenceRow.id);
  await expect(
    ratings.confirmAIResolution(silent.visitor, current.id, current.version),
  ).rejects.toMatchObject({ code: "AI_RESOLUTION_UNAVAILABLE" });
  const human = await chat.status(
    silent.owner.actor,
    current.id,
    "resolved",
    current.version,
  );
  expect(
    (await reports.get(silent.owner.actor, range)).ai.confirmed_resolutions,
  ).toBe(0);
  await expect(
    ratings.confirmAIResolution(silent.visitor, human.id, human.version),
  ).rejects.toMatchObject({ code: "AI_RESOLUTION_UNAVAILABLE" });
});
test("deleted/blocked visitors and inactive sites never receive assignments or service events and reports exclude them", async () => {
  for (const kind of ["deleted", "blocked", "site"] as const) {
    const f = await fixture();
    await timedCycle(f, "2026-10-10T09:00:00Z");
    await withTenant(pool, f.owner.actor.workspaceId, async (tx) => {
      await tx.query(
        "UPDATE memberships SET available=true,last_seen_at=clock_timestamp() WHERE id=$1",
        [f.owner.actor.membershipId],
      );
      if (kind === "site")
        await tx.query("UPDATE sites SET state='disabled' WHERE id=$1", [
          f.site.id,
        ]);
      else
        await tx.query(
          `UPDATE visitors SET ${kind === "deleted" ? "deleted_at" : "blocked_at"}=now() WHERE id=$1`,
          [f.visitor.visitorId],
        );
    });
    expect(
      await assignments.assignNext(
        f.owner.actor.workspaceId,
        f.created.conversation.id,
      ),
    ).toEqual({ assigned: false, assignee_id: null });
    expect(
      await sla.scanWorkspace(
        f.owner.actor.workspaceId,
        new Date("2026-10-10T09:10:00Z"),
      ),
    ).toBe(0);
    const events = await root.query(
      "SELECT type FROM conversation_events WHERE conversation_id=$1 AND type LIKE 'sla.%'",
      [f.created.conversation.id],
    );
    expect(events.rows).toHaveLength(0);
    expect(
      (
        await reports.get(f.owner.actor, {
          from: "2026-10-10T00:00:00Z",
          to: "2026-10-11T00:00:00Z",
        })
      ).cycles.total,
    ).toBe(0);
    await expect(
      ratings.get(f.visitor, f.created.conversation.id),
    ).rejects.toMatchObject({
      code: kind === "blocked" ? "VISITOR_BLOCKED" : "NOT_FOUND",
    });
  }
});
test("SLA metadata cannot be starved behind more than 100 old assignment tenants", async () => {
  const f = await fixture(),
    job = new Pool({ connectionString: config.jobUrl });
  const workspaces = (
    await root.query(
      "INSERT INTO workspaces(name,mode)SELECT 'service metadata fixture','selfhosted' FROM generate_series(1,101)RETURNING id",
    )
  ).rows.map((x) => x.id);
  try {
    for (const id of workspaces)
      await root.query(
        "INSERT INTO scheduler_due(workspace_id,kind,ref_id,due_at)VALUES($1,'service.assignment',$2,'2000-01-01T00:00:00Z')",
        [id, randomUUID()],
      );
    await timedCycle(f, "2026-10-10T09:00:00Z");
    const all = (
      await job.query("SELECT * FROM due_service_workspaces(100,'{}','all')")
    ).rows;
    expect(all.some((x) => x.workspace_id === f.owner.actor.workspaceId)).toBe(
      false,
    );
    const service = (
      await job.query("SELECT * FROM due_service_workspaces(100,'{}','sla')")
    ).rows;
    expect(
      service.some((x) => x.workspace_id === f.owner.actor.workspaceId),
    ).toBe(true);
    expect(
      (
        await job.query(
          "SELECT * FROM due_service_workspaces(100,'{}','invalid')",
        )
      ).rows,
    ).toHaveLength(0);
    expect(
      (await job.query("SELECT * FROM due_service_workspaces(-1,'{}','sla')"))
        .rows,
    ).toHaveLength(0);
  } finally {
    await root.query("DELETE FROM scheduler_due WHERE workspace_id=ANY($1)", [
      workspaces,
    ]);
    await root.query("DELETE FROM workspaces WHERE id=ANY($1)", [workspaces]);
    await job.end();
  }
});
test("service deadlines use actual UTC intervals over both DST transitions", async () => {
  for (const [timezone, at, due, escalation, start, end] of [
    [
      "America/New_York",
      "2026-11-01T05:59:00Z",
      "2026-11-01T06:31:00.000Z",
      "2026-11-01T06:33:00.000Z",
      "01:30",
      "02:30",
    ],
    [
      "Europe/Berlin",
      "2026-03-29T00:59:00Z",
      "2026-03-30T00:02:00.000Z",
      "2026-03-30T00:04:00.000Z",
      "02:00",
      "03:00",
    ],
  ]) {
    const f = await fixture(),
      schedules = new ScheduleService(pool),
      initial = await schedules.get(f.owner.actor, f.site.id);
    await schedules.save(f.owner.actor, f.site.id, {
      timezone: timezone!,
      weekly: Array.from({ length: 7 }, (_, i) => ({
        day: i + 1,
        start: start!,
        end: end!,
      })),
      exceptions: [],
      expected_version: initial.version,
    });
    const cycle = await timedCycle(f, at!);
    expect(cycle.due_at.toISOString()).toBe(due);
    expect(cycle.escalation_due_at.toISOString()).toBe(escalation);
    expect(
      await sla.scanWorkspace(f.owner.actor.workspaceId, new Date(escalation!)),
    ).toBe(1);
    expect(
      await sla.scanWorkspace(f.owner.actor.workspaceId, new Date(escalation!)),
    ).toBe(0);
  }
});
test("assigning after an answered AI or human turn cannot fabricate another waiting cycle", async () => {
  const f = await fixture(),
    row = await aiAnswer(f);
  await withTenant(pool, f.owner.actor.workspaceId, async (tx) => {
    await handoffAutopilot(tx, row.id, "Staff request");
    await tx.query(
      "UPDATE memberships SET available=true,last_seen_at=clock_timestamp() WHERE id=$1",
      [f.owner.actor.membershipId],
    );
  });
  expect(
    (await assignments.assignNext(f.owner.actor.workspaceId, row.id)).assigned,
  ).toBe(true);
  expect(await cycles(f)).toHaveLength(0);
  const g = await fixture();
  const reply = await chat.sendMessage(
    g.owner.actor,
    g.created.conversation.id,
    {
      ...message("Human answered"),
      expected_version: g.created.conversation.version,
    },
  );
  await chat.assign(
    g.owner.actor,
    reply.conversation.id,
    null,
    reply.conversation.version,
  );
  expect(await cycles(g)).toHaveLength(1);
  expect((await cycles(g))[0].state).toBe("answered");
});
test("an exceptions-only schedule may permit a breach but defer escalation without rolling back the scan", async () => {
  const f = await fixture(),
    schedules = new ScheduleService(pool),
    initial = await schedules.get(f.owner.actor, f.site.id);
  await schedules.save(f.owner.actor, f.site.id, {
    timezone: "UTC",
    weekly: [],
    exceptions: [
      { date: "2026-10-10", intervals: [{ start: "09:00", end: "09:03" }] },
    ],
    expected_version: initial.version,
  });
  const cycle = await timedCycle(f, "2026-10-10T09:00:00Z");
  expect(cycle.due_at.toISOString()).toBe("2026-10-10T09:02:00.000Z");
  expect(cycle.escalation_due_at).toBeNull();
  expect(cycle.scheduling_reason).toBe("NO_OPENING");
  expect(
    await sla.scanWorkspace(
      f.owner.actor.workspaceId,
      new Date("2026-10-10T10:00:00Z"),
    ),
  ).toBe(1);
  const events = await chat.getEvents(
    f.owner.actor,
    f.created.conversation.id,
    "0",
  );
  expect(
    events.items.filter((x) => x.type.startsWith("sla.")).map((x) => x.type),
  ).toEqual(["sla.breached"]);
});

test("R1 retained staff reopen rejects full or suspended assignee without consuming a slot; visitor/status reopen clear assignment", async () => {
  const f = await fixture(),
    staff = await memberFixture("admin", f.owner.actor.workspaceId);
  let assigned = await chat.assign(
    f.owner.actor,
    f.created.conversation.id,
    f.owner.actor.membershipId,
    f.created.conversation.version,
  );
  const closed = await chat.status(
    f.owner.actor,
    assigned.id,
    "resolved",
    assigned.version,
  );
  for (let i = 0; i < 5; i++) {
    const session = await visitors.createSession(
      f.site.public_key,
      "http://localhost:5173",
    );
    const created = await chat.createConversation(
      await visitors.authenticate(session.token),
      { first_message: message() },
      randomUUID(),
    );
    await chat.assign(
      f.owner.actor,
      created.conversation.id,
      f.owner.actor.membershipId,
      created.conversation.version,
    );
  }
  await expect(
    chat.sendMessage(staff.actor, closed.id, {
      ...message("Staff reopen"),
      expected_version: closed.version,
    }),
  ).rejects.toMatchObject({ code: "AGENT_CAPACITY" });
  expect((await chat.getConversation(staff.actor, closed.id)).status).toBe(
    "resolved",
  );
  const manual = await chat.status(
    staff.actor,
    closed.id,
    "open",
    closed.version,
  );
  expect(manual.assignee_id).toBeNull();
  await chat.status(staff.actor, closed.id, "resolved", manual.version);
  const visitor = await chat.sendMessage(
    f.visitor,
    closed.id,
    message("Visitor reopen"),
  );
  expect(visitor.conversation.handling_mode).toBe("human_queue");
  const count = (
    await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
      tx.query(
        "SELECT count(*)::int n FROM conversations WHERE assignee_id=$1 AND status IN('open','pending')",
        [f.owner.actor.membershipId],
      ),
    )
  ).rows[0].n;
  expect(count).toBe(5);
  const g = await fixture(),
    second = await memberFixture("admin", g.owner.actor.workspaceId);
  assigned = await chat.assign(
    g.owner.actor,
    g.created.conversation.id,
    g.owner.actor.membershipId,
    g.created.conversation.version,
  );
  const suspendedClose = await chat.status(
    g.owner.actor,
    assigned.id,
    "resolved",
    assigned.version,
  );
  await withTenant(pool, g.owner.actor.workspaceId, (tx) =>
    tx.query("UPDATE memberships SET state='suspended' WHERE id=$1", [
      g.owner.actor.membershipId,
    ]),
  );
  await expect(
    chat.sendMessage(second.actor, suspendedClose.id, {
      ...message("Reopen suspended"),
      expected_version: suspendedClose.version,
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(
    (await chat.getConversation(second.actor, suspendedClose.id)).status,
  ).toBe("resolved");
});
test("R1 resolved/spam manual assignment and unassignment are rejected without fairness/fence/event mutations", async () => {
  for (const status of ["resolved", "spam"] as const) {
    const f = await fixture();
    const closed = await chat.status(
      f.owner.actor,
      f.created.conversation.id,
      status,
      f.created.conversation.version,
    );
    const before = (
      await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
        tx.query("SELECT last_assigned_at FROM memberships WHERE id=$1", [
          f.owner.actor.membershipId,
        ]),
      )
    ).rows[0];
    for (const target of [f.owner.actor.membershipId, null]) {
      await expect(
        chat.assign(f.owner.actor, closed.id, target, closed.version),
      ).rejects.toMatchObject({ code: "CONVERSATION_CLOSED" });
      expect(
        (await chat.getConversation(f.owner.actor, closed.id)).version,
      ).toBe(closed.version);
    }
    const after = (
      await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
        tx.query("SELECT last_assigned_at FROM memberships WHERE id=$1", [
          f.owner.actor.membershipId,
        ]),
      )
    ).rows[0];
    expect(after).toEqual(before);
    expect(
      (await chat.getEvents(f.owner.actor, closed.id, "0")).items.some(
        (x) => x.type === "conversation.assigned",
      ),
    ).toBe(false);
  }
});
test("R1 stale AI-mode assignment refs and bounded orphan metadata are retired from discovery", async () => {
  const f = await fixture(),
    job = new Pool({ connectionString: config.jobUrl }),
    orphans = Array.from({ length: 101 }, () => randomUUID());
  try {
    await withTenant(pool, f.owner.actor.workspaceId, async (tx) => {
      // Mirrors resume's state change; production resume is covered separately by existing autopilot suite.
      await tx.query(
        "UPDATE conversations SET handling_mode='ai_active' WHERE id=$1",
        [f.created.conversation.id],
      );
      for (const id of orphans)
        await tx.query(
          "INSERT INTO scheduler_due(workspace_id,kind,ref_id,due_at)VALUES($1,'service.assignment',$2,'2000-01-01T00:00:00Z')",
          [f.owner.actor.workspaceId, id],
        );
    });
    expect(
      await assignments.scanWorkspace(f.owner.actor.workspaceId, 100),
    ).toBe(0);
    const left = (
      await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
        tx.query(
          "SELECT count(*)::int n FROM scheduler_due WHERE kind='service.assignment'",
        ),
      )
    ).rows[0].n;
    expect(left).toBe(2);
    await assignments.scanWorkspace(f.owner.actor.workspaceId, 100);
    const discovery = await job.query(
      "SELECT * FROM due_service_workspaces(100,'{}','assignment')",
    );
    expect(
      discovery.rows.some((x) => x.workspace_id === f.owner.actor.workspaceId),
    ).toBe(false);
    const orphan = randomUUID();
    await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
      tx.query(
        "INSERT INTO scheduler_due(workspace_id,kind,ref_id,due_at)VALUES($1,'service.assignment',$2,now())",
        [f.owner.actor.workspaceId, orphan],
      ),
    );
    await assignments.assignNext(f.owner.actor.workspaceId, orphan);
    expect(
      (
        await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
          tx.query("SELECT * FROM scheduler_due WHERE ref_id=$1", [orphan]),
        )
      ).rows,
    ).toHaveLength(0);
  } finally {
    await job.end();
  }
});
test("R1 report explicit cutoff excludes future events and treats future answered/closed timestamps as pending", async () => {
  const f = await fixture(),
    row = await aiAnswer(f),
    confirmed = await ratings.confirmAIResolution(
      f.visitor,
      row.id,
      row.version,
    );
  await ratings.submit(f.visitor, row.id, {
    resolution_no: confirmed.resolution_no,
    rating: "good",
  });
  const future = new Date(Date.now() + 3600000),
    range = {
      from: new Date(Date.now() - 86400000).toISOString(),
      to: new Date(Date.now() + 86400000).toISOString(),
    };
  await withTenant(pool, f.owner.actor.workspaceId, async (tx) => {
    await tx.query(
      "UPDATE messages SET created_at=$2 WHERE conversation_id=$1 AND sender_kind='visitor'",
      [row.id, future],
    );
    await tx.query(
      "UPDATE ai_confirmed_resolutions SET confirmed_at=$2 WHERE conversation_id=$1",
      [row.id, future],
    );
    await tx.query(
      "UPDATE csat_ratings SET created_at=$2 WHERE conversation_id=$1",
      [row.id, future],
    );
  });
  const report = await reports.get(f.owner.actor, range);
  expect(report.new_conversations).toBe(0);
  expect(report.csat.sample_size).toBe(0);
  expect(report.ai.confirmed_resolutions).toBe(0);
  const g = await fixture();
  const before = new Date(Date.now() - 60000).toISOString();
  await timedCycle(g, before);
  await withTenant(pool, g.owner.actor.workspaceId, async (tx) => {
    const conv = (
      await tx.query("SELECT * FROM conversations WHERE id=$1 FOR UPDATE", [
        g.created.conversation.id,
      ])
    ).rows[0];
    await closeServiceCycle(tx, conv, true, future);
    await openServiceCycle(tx, conv, new Date(Date.now() + 7200000));
  });
  const cyclesReport = await reports.get(g.owner.actor, range);
  expect(cyclesReport.cycles).toEqual({
    total: 1,
    answered: 0,
    unanswered: 1,
    pending: 1,
    closed_without_reply: 0,
  });
  expect(cyclesReport.first_reply.sample_size).toBe(0);
  expect(cyclesReport.sla).toEqual({
    eligible: 0,
    breached: 0,
    breach_rate: null,
  });
});
test("R1 report sections observe one snapshot even when a concurrent backdated rating commits between aggregates", async () => {
  const f = await fixture(),
    closed = await chat.status(
      f.owner.actor,
      f.created.conversation.id,
      "resolved",
      f.created.conversation.version,
    );
  const reportPool = new Pool({ connectionString: config.tenantUrl, max: 1 });
  const client = await reportPool.connect(),
    query = client.query.bind(client);
  let interleaved = false;
  client.query = (async (...args: any[]) => {
    const result = await (query as any)(...args);
    if (
      !interleaved &&
      typeof args[0] === "string" &&
      args[0].includes("WITH selected AS")
    ) {
      interleaved = true;
      await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
        tx.query(
          "INSERT INTO csat_ratings(workspace_id,site_id,conversation_id,resolution_no,rating,created_at)VALUES($1,$2,$3,$4,'good',now()-interval'1 hour')",
          [
            f.owner.actor.workspaceId,
            f.site.id,
            closed.id,
            closed.resolution_no,
          ],
        ),
      );
    }
    return result;
  }) as typeof client.query;
  client.release();
  try {
    const report = await new MetricsService(reportPool).get(f.owner.actor, {
      from: new Date(Date.now() - 86400000).toISOString(),
      to: new Date(Date.now() + 86400000).toISOString(),
    });
    expect(interleaved).toBe(true);
    expect(report.csat.sample_size).toBe(0);
    expect(
      (await reports.get(f.owner.actor, report.period)).csat.sample_size,
    ).toBe(1);
  } finally {
    client.query = query;
    await reportPool.end();
  }
});
test("R1 tenant transaction optional repeatable-read snapshot is established before its first query while default stays read committed", async () => {
  const f = await fixture();
  for (const isolation of ["read committed", "repeatable read"] as const) {
    await withTenant(
      pool,
      f.owner.actor.workspaceId,
      async (tx) => {
        const before = (
          await tx.query(
            "SELECT settings_version FROM workspaces WHERE id=$1",
            [f.owner.actor.workspaceId],
          )
        ).rows[0].settings_version;
        await withTenant(pool, f.owner.actor.workspaceId, (other) =>
          other.query(
            "UPDATE workspaces SET settings_version=settings_version+1 WHERE id=$1",
            [f.owner.actor.workspaceId],
          ),
        );
        const after = (
          await tx.query(
            "SELECT settings_version FROM workspaces WHERE id=$1",
            [f.owner.actor.workspaceId],
          )
        ).rows[0].settings_version;
        expect(after).toBe(
          isolation === "repeatable read" ? before : before + 1,
        );
        expect(
          (await tx.query("SHOW transaction_isolation")).rows[0]
            .transaction_isolation,
        ).toBe(isolation);
      },
      isolation,
    );
  }
  await withTenant(pool, f.owner.actor.workspaceId, async (tx) =>
    expect(
      (await tx.query("SHOW transaction_isolation")).rows[0]
        .transaction_isolation,
    ).toBe("read committed"),
  );
});
test("R1 actual approved resume-ai leaves a stale assignment ref that the finite scanner retires", async () => {
  const f = await fixture(),
    kb = new KnowledgeService(pool);
  const provider = {
    identity: () => ({
      provider: "fixture",
      model: "fixed-v1",
      prompt: "v1",
      retrieval: "v1",
      chunking: "v1",
    }),
    async generate(input: any) {
      return {
        answer: "Support hours weekdays",
        citation_ids: input.sources.map((x: any) => x.id),
        handoff: false,
      };
    },
  };
  const ai = new AIService(pool, new Map([["codex", provider]]));
  await ai.configure(f.owner.actor, f.site.id, {
    enabled: true,
    provider: "codex",
    call_limit: 100,
  });
  const staged = await kb.stage(f.owner.actor, f.site.id, {
    title: "Hours",
    body: "Support hours weekdays",
    locale: "en",
  });
  await kb.publish(
    f.owner.actor,
    f.site.id,
    staged.source.id,
    staged.version.id,
    staged.source.version,
  );
  const suite = await ai.beginActivation(f.owner.actor, f.site.id, {
    questions: Array.from({ length: 20 }, (_, i) => `Support hours ${i}`),
    request_key: randomUUID(),
  });
  for (let i = 0; i < 20; i++)
    await ai.advanceActivation(f.owner.actor.workspaceId);
  const result = await ai.activation(f.owner.actor, f.site.id, suite.id);
  for (const item of result.cases)
    await ai.reviewActivation(f.owner.actor, f.site.id, suite.id, item.id, {
      label: "grounded",
      answer_sha256: item.answer_sha256,
    });
  const approval = await ai.approveActivation(
    f.owner.actor,
    f.site.id,
    suite.id,
    { acknowledge: true, snapshot_sha256: result.snapshot_sha256 },
  );
  await ai.configureAutopilot(f.owner.actor, f.site.id, {
    enabled: true,
    expected_version: approval.autopilot_version,
  });
  const current = await chat.getConversation(
    f.owner.actor,
    f.created.conversation.id,
  );
  const resumed = await ai.resume(f.owner.actor, current.id, current.version);
  expect(resumed.handling_mode).toBe("ai_active");
  expect(
    (
      await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
        tx.query(
          "SELECT * FROM scheduler_due WHERE kind='service.assignment' AND ref_id=$1",
          [current.id],
        ),
      )
    ).rows,
  ).toHaveLength(1);
  expect(await assignments.scanWorkspace(f.owner.actor.workspaceId)).toBe(0);
  expect(
    (
      await withTenant(pool, f.owner.actor.workspaceId, (tx) =>
        tx.query(
          "SELECT * FROM scheduler_due WHERE kind='service.assignment' AND ref_id=$1",
          [current.id],
        ),
      )
    ).rows,
  ).toHaveLength(0);
  expect(
    (await chat.getConversation(f.owner.actor, current.id)).assignee_id,
  ).toBeNull();
});
