import { beforeAll, afterAll, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import {
  ScheduleService,
  DEFAULT_SCHEDULE,
} from "../../packages/domain/src/notifications/schedule.js";
import { PreferencesService } from "../../packages/domain/src/notifications/preferences.js";
import { NotificationService } from "../../packages/domain/src/notifications/service.js";
import type {
  NotificationPort,
  NotificationResult,
} from "../../packages/domain/src/ports/notifications.js";
const db = attachmentDatabase();
const allowed = (endpoint: string) =>
  endpoint.startsWith("https://push.example.test/");
const prefs = new PreferencesService(db.pool, {
  masterKey: db.config.masterKey,
  capabilities: { email: true, push: true },
  allowsPushEndpoint: allowed,
});
const sent: Array<any> = [];
let outcome: NotificationResult = { status: "sent" };
const port: NotificationPort = {
  capabilities: { email: true, push: true },
  allowsPushEndpoint: allowed,
  email: async (input) => {
    sent.push(input);
    return outcome;
  },
  push: async (input) => {
    sent.push(input);
    return outcome;
  },
};
const service = new NotificationService(db.pool, port, {
  masterKey: db.config.masterKey,
  publicUrl: "http://localhost:4000",
});
beforeAll(() => db.start());
afterAll(async () => {
  await service.stop();
  await db.stop();
});
async function fixture() {
  const actor = (await db.member()).actor;
  const site = await new WorkspacesService(db.pool).createSite(actor, {
    name: "Notifications",
    origin: "http://localhost:4000",
  });
  const vs = new VisitorService(db.pool, db.auth, db.config),
    session = await vs.createSession(site.public_key, "http://localhost:4000"),
    visitor = await vs.authenticate(session.token);
  const chat = new ConversationsService(db.pool),
    created = await chat.createConversation(
      visitor,
      {
        first_message: {
          body: "NEVER copy this private chat text",
          client_message_id: randomUUID(),
          attachment_ids: [],
        },
      },
      randomUUID(),
    );
  return { actor, site, visitor, chat, ...created };
}
async function optin(actor: any) {
  const p = await prefs.get(actor);
  return prefs.update(actor, {
    expected_version: p.version,
    channels: { email: true, push: false },
  });
}
async function schedule(f: Awaited<ReturnType<typeof fixture>>) {
  return withTenant(db.pool, f.actor.workspaceId, async (tx) => {
    const e = (
      await tx.query(
        "SELECT * FROM outbox_events WHERE aggregate_id=$1 ORDER BY created_at LIMIT 1",
        [f.conversation.id],
      )
    ).rows[0];
    await service.schedule(tx, e);
    await service.schedule(tx, e);
    return e;
  });
}
async function claim() {
  return (await db.jobs.query("SELECT * FROM claim_notification_job()"))
    .rows[0];
}
test("own optimistic preferences, server presence, capability and membership fences", async () => {
  const f = await fixture(),
    p = await prefs.get(f.actor);
  expect(p.channels).toEqual({ email: false, push: false });
  expect(p.version).toBe(1);
  expect(p.presence.online).toBe(false);
  await optin(f.actor);
  await expect(
    prefs.update(f.actor, {
      expected_version: 1,
      channels: { email: false, push: false },
    }),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  expect((await prefs.presence(f.actor, { available: true })).online).toBe(
    true,
  );
  await db.root.query(
    "UPDATE memberships SET last_seen_at=now()-interval'61 seconds'WHERE id=$1",
    [f.actor.membershipId],
  );
  expect((await prefs.get(f.actor)).presence.online).toBe(false);
  expect((await prefs.presence(f.actor, { available: false })).online).toBe(
    false,
  );
  const disabled = new PreferencesService(db.pool, {
    masterKey: db.config.masterKey,
    capabilities: { email: false, push: false },
  });
  await expect(
    disabled.update(f.actor, {
      expected_version: 2,
      channels: { email: true, push: false },
    }),
  ).rejects.toMatchObject({ code: "CHANNEL_UNAVAILABLE" });
  await db.root.query("UPDATE memberships SET state='suspended'WHERE id=$1", [
    f.actor.membershipId,
  ]);
  await expect(prefs.get(f.actor)).rejects.toMatchObject({ status: 404 });
});
test("immutable default UTC schedule, current admin writes and foreign site404", async () => {
  const f = await fixture(),
    s = new ScheduleService(db.pool),
    first = await s.get(f.actor, f.site.id);
  expect(first).toMatchObject({ ...DEFAULT_SCHEDULE, version: 1 });
  const next = await s.save(f.actor, f.site.id, {
    expected_version: 1,
    timezone: "Europe/Berlin",
    weekly: [{ day: 1, start: "09:00", end: "17:00" }],
    exceptions: [],
  });
  expect(next.version).toBe(2);
  expect(
    (
      await db.root.query(
        "SELECT count(*)FROM business_schedules WHERE site_id=$1",
        [f.site.id],
      )
    ).rows[0].count,
  ).toBe("2");
  expect(
    (await db.root.query("SELECT timezone FROM sites WHERE id=$1", [f.site.id]))
      .rows[0].timezone,
  ).toBe("Europe/Berlin");
  const agent = (await db.member("agent", f.actor.workspaceId)).actor;
  await expect(
    s.save(agent, f.site.id, { ...DEFAULT_SCHEDULE, expected_version: 2 }),
  ).rejects.toMatchObject({ status: 403 });
  const other = (await db.member()).actor;
  await expect(s.get(other, f.site.id)).rejects.toMatchObject({ status: 404 });
  await expect(
    withTenant(db.pool, f.actor.workspaceId, (tx) =>
      tx.query("UPDATE business_schedules SET timezone='UTC'WHERE site_id=$1", [
        f.site.id,
      ]),
    ),
  ).rejects.toBeTruthy();
});
test("canonical public visitor event deduplicates intentions and sends metadata only", async () => {
  const f = await fixture();
  await optin(f.actor);
  const e = await schedule(f);
  const jobs = (
    await db.root.query(
      "SELECT * FROM notification_deliveries WHERE event_id=$1",
      [e.id],
    )
  ).rows;
  expect(jobs).toHaveLength(1);
  expect(JSON.stringify(jobs)).not.toContain("NEVER");
  const c = await claim();
  expect(Object.keys(c).sort()).toEqual(["fence", "job_id", "workspace_id"]);
  const n = sent.length;
  await service.process(c);
  expect(sent).toHaveLength(n + 1);
  expect(sent.at(-1)).toMatchObject({
    event_id: e.id,
    type: "message.created",
    conversation_id: f.conversation.id,
    site_id: f.site.id,
  });
  expect(JSON.stringify(sent.at(-1))).not.toContain("NEVER");
  expect(
    (
      await db.root.query(
        "SELECT state FROM notification_deliveries WHERE event_id=$1",
        [e.id],
      )
    ).rows[0].state,
  ).toBe("sent");
  expect(
    (
      await db.root.query(
        "SELECT state FROM notification_journal WHERE event_id=$1",
        [e.id],
      )
    ).rows[0].state,
  ).toBe("sent");
});
test("current online/pref/deletion state suppresses before send; stale fence cannot settle", async () => {
  const f = await fixture();
  await optin(f.actor);
  await schedule(f);
  const c = await claim(),
    n = sent.length;
  await prefs.presence(f.actor, { available: true });
  await service.process(c);
  expect(sent.length).toBe(n);
  const g = await fixture();
  await optin(g.actor);
  await schedule(g);
  const old = await claim();
  await db.root.query(
    "UPDATE notification_jobs SET lease_until=now()-interval'1 second'WHERE job_id=$1",
    [old.job_id],
  );
  const newer = await claim();
  expect(newer.fence).toBeGreaterThan(old.fence);
  await service.process(old);
  expect(sent.length).toBe(n);
  await db.root.query("UPDATE visitors SET deleted_at=now()WHERE id=$1", [
    g.visitor.visitorId,
  ]);
  await service.process(newer);
  expect(sent.length).toBe(n);
});
async function sessionFor(actor: any) {
  return (
    await db.root.query('SELECT id FROM session WHERE "userId"=$1 LIMIT 1', [
      actor.userId,
    ])
  ).rows[0].id as string;
}
function pushInput() {
  return {
    endpoint: `https://push.example.test/${randomUUID()}`,
    keys: {
      p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString(
        "base64url",
      ),
      auth: Buffer.alloc(16, 2).toString("base64url"),
    },
  };
}
test("push keys encrypted, fail-closed endpoint validation, own current auth session and revoked session denied", async () => {
  const f = await fixture(),
    id = await sessionFor(f.actor),
    input = pushInput();
  const sub = await prefs.subscribe(f.actor, id, input);
  expect(Object.keys(sub).sort()).toEqual(["created_at", "id", "revoked_at"]);
  expect(await prefs.subscriptions(f.actor, id)).toHaveLength(1);
  const raw = (
    await db.root.query("SELECT *FROM push_subscriptions WHERE id=$1", [sub.id])
  ).rows[0];
  expect(raw.sealed).not.toContain(input.endpoint);
  expect(raw.sealed).not.toContain(input.keys.auth);
  const other = (await db.member("agent", f.actor.workspaceId)).actor;
  await expect(prefs.subscribe(other, id, input)).rejects.toMatchObject({
    status: 404,
  });
  await expect(prefs.revokeSubscription(other, sub.id)).rejects.toMatchObject({
    status: 404,
  });
  const noPolicy = new PreferencesService(db.pool, {
    masterKey: db.config.masterKey,
    capabilities: { email: true, push: true },
  });
  await expect(noPolicy.subscribe(f.actor, id, input)).rejects.toMatchObject({
    code: "INVALID_DESTINATION",
  });
  await prefs.update(f.actor, {
    expected_version: 1,
    channels: { email: false, push: true },
  });
  await schedule(f);
  const c = await claim(),
    n = sent.length;
  await db.auth.query("DELETE FROM session WHERE id=$1", [id]);
  await service.process(c);
  expect(sent.length).toBe(n);
  expect(
    (
      await db.root.query(
        "SELECT state FROM notification_deliveries WHERE id=$1",
        [c.job_id],
      )
    ).rows[0].state,
  ).toBe("suppressed");
});
test("actual retries initial+five, exact delay/journal redaction and workspace Admin manual retry", async () => {
  const f = await fixture();
  await optin(f.actor);
  await schedule(f);
  outcome = { status: "transient", code: "TRANSPORT_FAILURE" };
  const delays = [60, 300, 1800, 7200, 43200];
  let jobId = "";
  for (let attempt = 1; attempt <= 6; attempt++) {
    const c = await claim();
    jobId = c.job_id;
    const before = Date.now();
    await service.process(c);
    const job = (
      await db.root.query("SELECT *FROM notification_deliveries WHERE id=$1", [
        jobId,
      ])
    ).rows[0];
    expect(job.attempts).toBe(attempt);
    expect(job.state).toBe(attempt < 6 ? "queued" : "dead");
    if (attempt < 6) {
      expect((job.due_at.getTime() - before) / 1000).toBeGreaterThanOrEqual(
        delays[attempt - 1]!,
      );
      expect((job.due_at.getTime() - before) / 1000).toBeLessThan(
        delays[attempt - 1]! + 2,
      );
      await withTenant(db.pool, f.actor.workspaceId, (tx) =>
        tx.query(
          "UPDATE notification_deliveries SET due_at=clock_timestamp()WHERE id=$1",
          [jobId],
        ),
      );
    }
  }
  const journal = (
    await db.root.query("SELECT *FROM notification_journal WHERE job_id=$1", [
      jobId,
    ])
  ).rows;
  expect(journal).toHaveLength(6);
  expect(journal.every((j) => j.state === "failed")).toBe(true);
  expect(JSON.stringify(journal)).not.toMatch(
    /example\.test|NEVER|endpoint|TRANSPORT_SECRET/,
  );
  const agent = (await db.member("agent", f.actor.workspaceId)).actor;
  await expect(prefs.retry(agent, jobId)).rejects.toMatchObject({
    status: 403,
  });
  await expect(prefs.deliveryLog(agent)).rejects.toMatchObject({ status: 403 });
  const foreign = (await db.member()).actor;
  await expect(prefs.retry(foreign, jobId)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    prefs.deliveryLog(foreign, { before_id: jobId }),
  ).rejects.toMatchObject({ status: 404 });
  expect(
    (await prefs.deliveryLog(f.actor)).items.find((x) => x.id === jobId)?.state,
  ).toBe("dead");
  await prefs.retry(f.actor, jobId);
  outcome = { status: "sent" };
  await service.process(await claim());
  expect(
    (
      await db.root.query(
        "SELECT state,attempts,manual_retries FROM notification_deliveries WHERE id=$1",
        [jobId],
      )
    ).rows[0],
  ).toMatchObject({ state: "sent", attempts: 1, manual_retries: 1 });
});
test("quiet crossing midnight defers without consuming attempts; late disabled preference suppresses retry", async () => {
  const f = await fixture();
  await optin(f.actor);
  const now = new Date(),
    start = new Date(now.getTime() - 3600000).toISOString().slice(11, 16),
    end = new Date(now.getTime() + 3600000).toISOString().slice(11, 16);
  await prefs.update(f.actor, {
    expected_version: 2,
    quiet_hours: { timezone: "UTC", start, end },
  });
  await schedule(f);
  let c = await claim();
  const n = sent.length;
  await service.process(c);
  let job = (
    await db.root.query("SELECT *FROM notification_deliveries WHERE id=$1", [
      c.job_id,
    ])
  ).rows[0];
  expect(job.state).toBe("queued");
  expect(job.attempts).toBe(0);
  expect(job.due_at.getTime()).toBeGreaterThan(now.getTime());
  expect(sent.length).toBe(n);
  await prefs.update(f.actor, { expected_version: 3, quiet_hours: null });
  await withTenant(db.pool, f.actor.workspaceId, (tx) =>
    tx.query(
      "UPDATE notification_deliveries SET due_at=clock_timestamp()WHERE id=$1",
      [c.job_id],
    ),
  );
  c = await claim();
  outcome = { status: "unknown", code: "TIMEOUT" };
  await service.process(c);
  job = (
    await db.root.query("SELECT *FROM notification_deliveries WHERE id=$1", [
      c.job_id,
    ])
  ).rows[0];
  expect(job.state).toBe("queued");
  await prefs.update(f.actor, {
    expected_version: 4,
    channels: { email: false, push: false },
  });
  await withTenant(db.pool, f.actor.workspaceId, (tx) =>
    tx.query(
      "UPDATE notification_deliveries SET due_at=clock_timestamp()WHERE id=$1",
      [c.job_id],
    ),
  );
  const after = sent.length;
  await service.process(await claim());
  expect(sent.length).toBe(after);
  outcome = { status: "sent" };
});
test("private notes, agent replies, unsupported and forged caller events cannot schedule", async () => {
  const f = await fixture();
  await optin(f.actor);
  await f.chat.sendMessage(f.actor, f.conversation.id, {
    body: "PRIVATE NOTE EMAIL MUST NOT EXIST",
    client_message_id: randomUUID(),
    attachment_ids: [],
    visibility: "private",
    expected_version: f.conversation.version,
  });
  await f.chat.sendMessage(f.actor, f.conversation.id, {
    body: "Staff public reply",
    client_message_id: randomUUID(),
    attachment_ids: [],
    expected_version: (await f.chat.getConversation(f.actor, f.conversation.id))
      .version,
  });
  await withTenant(db.pool, f.actor.workspaceId, async (tx) => {
    for (const e of (
      await tx.query("SELECT *FROM outbox_events WHERE aggregate_id=$1", [
        f.conversation.id,
      ])
    ).rows) {
      if (e.event_type === "message.created") {
        const sender = (
          await tx.query(
            "SELECT m.sender_kind FROM messages m JOIN conversation_events ce ON ce.conversation_id=m.conversation_id AND ce.seq=m.seq WHERE ce.id=$1",
            [e.id],
          )
        ).rows[0];
        if (sender.sender_kind === "visitor") continue;
      }
      await service.schedule(tx, e);
    }
    await service.schedule(tx, {
      id: randomUUID(),
      aggregate_id: f.conversation.id,
      event_type: "message.created",
    });
  });
  expect(
    (
      await db.root.query(
        "SELECT count(*)FROM notification_deliveries WHERE conversation_id=$1",
        [f.conversation.id],
      )
    ).rows[0].count,
  ).toBe("0");
});
test("assigned recipient excludes originating member and metadata-only job role cannot read tenant/auth content", async () => {
  const f = await fixture();
  await optin(f.actor);
  const agent = (await db.member("agent", f.actor.workspaceId)).actor;
  await optin(agent);
  const changed = await f.chat.assign(
    f.actor,
    f.conversation.id,
    f.actor.membershipId,
    f.conversation.version,
  );
  await withTenant(db.pool, f.actor.workspaceId, async (tx) => {
    const e = (
      await tx.query(
        "SELECT *FROM outbox_events WHERE aggregate_id=$1 AND event_type='conversation.assigned' ORDER BY created_at DESC LIMIT 1",
        [f.conversation.id],
      )
    ).rows[0];
    await service.schedule(tx, e);
  });
  expect(
    (
      await db.root.query(
        "SELECT count(*)FROM notification_deliveries WHERE conversation_id=$1",
        [f.conversation.id],
      )
    ).rows[0].count,
  ).toBe("0");
  await f.chat.assign(
    f.actor,
    f.conversation.id,
    agent.membershipId,
    changed.version,
  );
  await withTenant(db.pool, f.actor.workspaceId, async (tx) => {
    for (const e of (
      await tx.query(
        "SELECT *FROM outbox_events WHERE aggregate_id=$1 AND event_type='conversation.assigned' ORDER BY created_at DESC LIMIT 1",
        [f.conversation.id],
      )
    ).rows)
      await service.schedule(tx, e);
  });
  const rows = (
    await db.root.query(
      "SELECT *FROM notification_deliveries WHERE conversation_id=$1",
      [f.conversation.id],
    )
  ).rows;
  expect(rows).toHaveLength(1);
  expect(rows[0].membership_id).toBe(agent.membershipId);
  await service.process(await claim());
  for (const table of [
    "messages",
    "notification_deliveries",
    "push_subscriptions",
    '"user"',
    "session",
  ])
    await expect(db.jobs.query(`SELECT *FROM ${table}`)).rejects.toBeTruthy();
});
test("permanent push410 revokes the exact subscription and cannot be manually reused", async () => {
  const f = await fixture(),
    id = await sessionFor(f.actor),
    _sub = await prefs.subscribe(f.actor, id, pushInput());
  await prefs.update(f.actor, {
    expected_version: 1,
    channels: { email: false, push: true },
  });
  await schedule(f);
  outcome = { status: "permanent", code: "INVALID_DESTINATION" };
  const c = await claim();
  await service.process(c);
  outcome = { status: "sent" };
  expect(
    (await prefs.subscriptions(f.actor, id))[0]?.revoked_at,
  ).not.toBeNull();
  expect(
    (
      await db.root.query(
        "SELECT state FROM notification_deliveries WHERE id=$1",
        [c.job_id],
      )
    ).rows[0].state,
  ).toBe("dead");
  await prefs.retry(f.actor, c.job_id);
  const n = sent.length;
  await service.process(await claim());
  expect(sent.length).toBe(n);
});
async function waitUntil(check: () => Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw Error("Timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}
test("current removal/block/site/workspace barriers deny every transport attempt", async () => {
  for (const barrier of ["member", "blocked", "site", "workspace"]) {
    const f = await fixture();
    await optin(f.actor);
    await schedule(f);
    const c = await claim(),
      n = sent.length;
    if (barrier === "member")
      await db.root.query(
        "UPDATE memberships SET state='suspended'WHERE id=$1",
        [f.actor.membershipId],
      );
    else if (barrier === "blocked")
      await db.root.query("UPDATE visitors SET blocked_at=now()WHERE id=$1", [
        f.visitor.visitorId,
      ]);
    else if (barrier === "site")
      await db.root.query("UPDATE sites SET state='disabled'WHERE id=$1", [
        f.site.id,
      ]);
    else
      await db.root.query(
        "UPDATE workspaces SET lifecycle='deleting'WHERE id=$1",
        [f.actor.workspaceId],
      );
    await service.process(c);
    expect(sent.length).toBe(n);
    expect(
      (
        await db.root.query(
          "SELECT state FROM notification_deliveries WHERE id=$1",
          [c.job_id],
        )
      ).rows[0].state,
    ).toBe("suppressed");
  }
});
test("durable8global2workspace slots, persistent third-workspace RR and independent occupied attachment slots", async () => {
  const fixtures = await Promise.all(
    Array.from({ length: 5 }, () => fixture()),
  );
  for (const f of fixtures) {
    await optin(f.actor);
    for (let i = 0; i < 3; i++)
      await f.chat.sendMessage(f.visitor, f.conversation.id, {
        body: "Visitor backlog",
        client_message_id: randomUUID(),
        attachment_ids: [],
      });
    await withTenant(db.pool, f.actor.workspaceId, async (tx) => {
      for (const e of (
        await tx.query("SELECT *FROM outbox_events WHERE aggregate_id=$1", [
          f.conversation.id,
        ])
      ).rows)
        await service.schedule(tx, e);
    });
  }
  for (let i = 0; i < 2; i++)
    await db.root.query(
      "INSERT INTO attachment_jobs(attachment_id,workspace_id,kind,due_at,lease_until)VALUES($1,$2,'process',now(),now()+interval'1 hour')",
      [randomUUID(), fixtures[0]!.actor.workspaceId],
    );
  const claims = await Promise.all(Array.from({ length: 12 }, () => claim())),
    valid = claims.filter(Boolean);
  expect(valid).toHaveLength(8);
  const counts = new Map<string, number>();
  for (const c of valid)
    counts.set(c.workspace_id, (counts.get(c.workspace_id) ?? 0) + 1);
  expect([...counts.values()].every((v) => v <= 2)).toBe(true);
  expect(counts.size).toBe(5);
  expect(
    (
      await db.root.query(
        "SELECT count(*)FROM notification_workspace_turns WHERE workspace_id=ANY($1::uuid[])",
        [fixtures.map((f) => f.actor.workspaceId)],
      )
    ).rows[0].count,
  ).toBe("5");
  for (const f of fixtures) await prefs.presence(f.actor, { available: true });
  for (const c of valid) await service.process(c);
  // Suppress remaining ready intentions to keep subsequent tests independent.
  for (const f of fixtures)
    await withTenant(db.pool, f.actor.workspaceId, (tx) =>
      tx.query(
        "UPDATE notification_deliveries SET state='suppressed'WHERE state='queued'",
      ),
    );
});
test("late external completion cannot commit after replacement fence; new owner records unknown then retries", async () => {
  const f = await fixture();
  await optin(f.actor);
  await schedule(f);
  const c = await claim();
  let entered = false,
    release: (r: NotificationResult) => void = () => {};
  const late = new NotificationService(
    db.pool,
    {
      ...port,
      email: async () => {
        entered = true;
        return new Promise<NotificationResult>((r) => {
          release = r;
        });
      },
    },
    { masterKey: db.config.masterKey, publicUrl: "http://localhost:4000" },
  );
  const pending = late.process(c);
  await waitUntil(async () => entered);
  await db.root.query(
    "UPDATE notification_jobs SET lease_until=now()-interval'1 second'WHERE job_id=$1",
    [c.job_id],
  );
  const replacement = await claim();
  release({ status: "sent" });
  await pending;
  expect(
    (
      await db.root.query(
        "SELECT state FROM notification_deliveries WHERE id=$1",
        [c.job_id],
      )
    ).rows[0].state,
  ).toBe("running");
  await service.process(replacement);
  expect(
    (
      await db.root.query(
        "SELECT state FROM notification_deliveries WHERE id=$1",
        [c.job_id],
      )
    ).rows[0].state,
  ).toBe("sent");
  expect(
    (
      await db.root.query(
        "SELECT state FROM notification_journal WHERE job_id=$1 ORDER BY fence",
        [c.job_id],
      )
    ).rows.map((x) => x.state),
  ).toEqual(["unknown", "sent"]);
  await late.stop();
});
test("stop cancels hung adapter, drains owned work, and late callback cannot change settled journal", async () => {
  const f = await fixture();
  await optin(f.actor);
  await schedule(f);
  const c = await claim();
  let signal: AbortSignal | undefined,
    release: (r: NotificationResult) => void = () => {};
  const stopped = new NotificationService(
    db.pool,
    {
      ...port,
      email: async (_input, s) => {
        signal = s;
        return new Promise<NotificationResult>((r) => {
          release = r;
        });
      },
    },
    { masterKey: db.config.masterKey, publicUrl: "http://localhost:4000" },
  );
  const processing = stopped.process(c);
  await waitUntil(async () => !!signal);
  const before = Date.now();
  await stopped.stop();
  await processing;
  expect(Date.now() - before).toBeLessThan(1000);
  expect(signal!.aborted).toBe(true);
  const beforeJournal = (
    await db.root.query("SELECT *FROM notification_journal WHERE job_id=$1", [
      c.job_id,
    ])
  ).rows;
  expect(beforeJournal[0].state).toBe("unknown");
  release({ status: "sent" });
  await new Promise((r) => setTimeout(r, 30));
  expect(
    (
      await db.root.query("SELECT *FROM notification_journal WHERE job_id=$1", [
        c.job_id,
      ])
    ).rows,
  ).toEqual(beforeJournal);
  await withTenant(db.pool, f.actor.workspaceId, (tx) =>
    tx.query(
      "UPDATE notification_deliveries SET state='suppressed'WHERE id=$1",
      [c.job_id],
    ),
  );
});
test("HTTP10s and SMTP20s deadlines cancel adapters and record safe failed/unknown retry outcomes", async () => {
  for (const channel of ["push", "email"] as const) {
    const f = await fixture();
    if (channel === "push")
      await prefs.subscribe(f.actor, await sessionFor(f.actor), pushInput());
    await prefs.update(f.actor, {
      expected_version: 1,
      channels: { email: channel === "email", push: channel === "push" },
    });
    await schedule(f);
    const c = await claim();
    let signal: AbortSignal | undefined;
    const hang = async (
      _input: any,
      s: AbortSignal,
    ): Promise<NotificationResult> => {
      signal = s;
      return new Promise(() => {});
    };
    const bounded = new NotificationService(
        db.pool,
        { ...port, email: hang, push: hang },
        { masterKey: db.config.masterKey, publicUrl: "http://localhost:4000" },
      ),
      started = Date.now();
    await bounded.process(c);
    expect(Date.now() - started).toBeGreaterThanOrEqual(
      channel === "email" ? 20000 : 10000,
    );
    expect(Date.now() - started).toBeLessThan(
      channel === "email" ? 22000 : 12000,
    );
    expect(signal!.aborted).toBe(true);
    const journal = (
      await db.root.query(
        "SELECT state,error_code FROM notification_journal WHERE job_id=$1",
        [c.job_id],
      )
    ).rows[0];
    expect(journal).toEqual({
      state: channel === "email" ? "unknown" : "failed",
      error_code: "TIMEOUT",
    });
    await bounded.stop();
    await withTenant(db.pool, f.actor.workspaceId, (tx) =>
      tx.query(
        "UPDATE notification_deliveries SET state='suppressed'WHERE id=$1",
        [c.job_id],
      ),
    );
  }
}, 40000);
test("SMTP fake sent-before-SIGKILL reclaims actual30s lease and may deliver same event twice", async () => {
  const { fork } = await import("node:child_process");
  const f = await fixture();
  await optin(f.actor);
  const e = await schedule(f),
    c = await claim();
  await db.root.query(
    "CREATE TABLE test_notification_effects(id bigint GENERATED ALWAYS AS IDENTITY,event_id uuid NOT NULL)",
  );
  const child = fork("tests/fixtures/notification-crash-child.ts", [], {
    execArgv: ["--import", "tsx"],
    env: { ...process.env, TMPDIR: "/var/tmp" },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  try {
    const sentMessage = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("Child fake delivery timeout")),
        5000,
      );
      child.once("message", (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      child.once("error", reject);
    });
    child.send({
      tenantUrl: db.config.tenantUrl,
      migrationUrl: db.config.migrationUrl,
      masterKey: db.config.masterKey,
      claim: c,
    });
    expect(await sentMessage).toEqual({ sent: true, event_id: e.id });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    const deadline = Date.now() + 35000;
    let recovered: any;
    while (!recovered) {
      recovered = await claim();
      if (Date.now() > deadline) throw Error("Lease recovery timeout");
      if (!recovered) await new Promise((r) => setTimeout(r, 100));
    }
    expect(recovered.job_id).toBe(c.job_id);
    expect(recovered.fence).toBeGreaterThan(c.fence);
    const duplicate = new NotificationService(
      db.pool,
      {
        ...port,
        email: async (input) => {
          await db.root.query(
            "INSERT INTO test_notification_effects(event_id)VALUES($1)",
            [input.event_id],
          );
          return { status: "sent" };
        },
      },
      { masterKey: db.config.masterKey, publicUrl: "http://localhost:4000" },
    );
    await duplicate.process(recovered);
    await duplicate.stop();
    expect(
      (
        await db.root.query(
          "SELECT count(*)FROM test_notification_effects WHERE event_id=$1",
          [e.id],
        )
      ).rows[0].count,
    ).toBe("2");
    expect(
      (
        await db.root.query(
          "SELECT state FROM notification_journal WHERE job_id=$1 ORDER BY fence",
          [c.job_id],
        )
      ).rows.map((x) => x.state),
    ).toEqual(["unknown", "sent"]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
    }
  }
}, 45000);
test("logout while push is in flight denies late session-valid settlement", async () => {
  const f = await fixture(),
    session = await sessionFor(f.actor);
  await prefs.subscribe(f.actor, session, pushInput());
  await prefs.update(f.actor, {
    expected_version: 1,
    channels: { email: false, push: true },
  });
  await schedule(f);
  const c = await claim();
  let entered = false,
    release: (r: NotificationResult) => void = () => {};
  const slow = new NotificationService(
    db.pool,
    {
      ...port,
      push: async () => {
        entered = true;
        return new Promise<NotificationResult>((r) => {
          release = r;
        });
      },
    },
    { masterKey: db.config.masterKey, publicUrl: "http://localhost:4000" },
  );
  const pending = slow.process(c);
  await waitUntil(async () => entered);
  await db.auth.query("DELETE FROM session WHERE id=$1", [session]);
  release({ status: "sent" });
  await pending;
  expect(
    (
      await db.root.query(
        "SELECT state FROM notification_deliveries WHERE id=$1",
        [c.job_id],
      )
    ).rows[0].state,
  ).toBe("suppressed");
  expect(
    (
      await db.root.query(
        "SELECT state FROM notification_journal WHERE job_id=$1",
        [c.job_id],
      )
    ).rows[0].state,
  ).toBe("sent");
  await slow.stop();
});
test("fence row stays locked through finalize and foreign tenant cannot borrow a fence", async () => {
  const f = await fixture();
  await optin(f.actor);
  await schedule(f);
  const c = await claim();
  await db.root.query(
    "UPDATE notification_jobs SET lease_until=clock_timestamp()+interval'1 second'WHERE job_id=$1",
    [c.job_id],
  );
  let unlock: () => void = () => {},
    locked = false;
  const held = withTenant(db.pool, f.actor.workspaceId, async (tx) => {
    expect(
      (
        await tx.query("SELECT notification_fence_current($1,$2)AS ok", [
          c.job_id,
          c.fence,
        ])
      ).rows[0].ok,
    ).toBe(true);
    locked = true;
    await new Promise<void>((r) => {
      unlock = r;
    });
    await tx.query(
      "UPDATE notification_deliveries SET state='sent'WHERE id=$1",
      [c.job_id],
    );
  });
  await waitUntil(async () => locked);
  await new Promise((r) => setTimeout(r, 1100));
  expect(await claim()).toBeUndefined();
  unlock();
  await held;
  const other = (await db.member()).actor;
  expect(
    await withTenant(
      db.pool,
      other.workspaceId,
      async (tx) =>
        (
          await tx.query("SELECT notification_fence_current($1,$2)AS ok", [
            c.job_id,
            c.fence,
          ])
        ).rows[0].ok,
    ),
  ).toBe(false);
});
test("worker PG transaction timeout rolls back prepare without killing process or retaining a connection", async () => {
  const f = await fixture();
  await optin(f.actor);
  await schedule(f);
  const c = await claim();
  await db.root.query(
    `CREATE FUNCTION test_notification_prepare_pause()RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.job_id='${c.job_id}'::uuid THEN PERFORM pg_sleep(6);END IF;RETURN NEW;END$$;CREATE TRIGGER test_notification_prepare_pause BEFORE INSERT ON notification_journal FOR EACH ROW EXECUTE FUNCTION test_notification_prepare_pause()`,
  );
  const start = Date.now();
  await expect(service.process(c)).rejects.toBeTruthy();
  expect(Date.now() - start).toBeLessThan(7000);
  await db.root.query(
    "DROP TRIGGER test_notification_prepare_pause ON notification_journal;DROP FUNCTION test_notification_prepare_pause()",
  );
  expect(
    (
      await db.root.query(
        "SELECT state,attempts FROM notification_deliveries WHERE id=$1",
        [c.job_id],
      )
    ).rows[0],
  ).toEqual({ state: "queued", attempts: 0 });
  expect(
    (
      await db.root.query(
        "SELECT count(*)FROM notification_journal WHERE job_id=$1",
        [c.job_id],
      )
    ).rows[0].count,
  ).toBe("0");
  await db.root.query(
    "UPDATE notification_jobs SET lease_until=now()-interval'1 second'WHERE job_id=$1",
    [c.job_id],
  );
  await service.process(await claim());
  expect(
    (
      await db.root.query(
        "SELECT state FROM notification_deliveries WHERE id=$1",
        [c.job_id],
      )
    ).rows[0].state,
  ).toBe("sent");
});
test("sixth crashed attempt records unknown before dead instead of leaving started journal forever", async () => {
  const f = await fixture();
  await optin(f.actor);
  const e = await schedule(f),
    c = await claim();
  await withTenant(db.pool, f.actor.workspaceId, async (tx) => {
    await tx.query(
      "UPDATE notification_deliveries SET state='running',attempts=6 WHERE id=$1",
      [c.job_id],
    );
    await tx.query(
      "INSERT INTO notification_journal(workspace_id,job_id,event_id,fence,attempt,state)VALUES($1,$2,$3,$4,6,'started')",
      [f.actor.workspaceId, c.job_id, e.id, c.fence],
    );
  });
  await db.root.query(
    "UPDATE notification_jobs SET lease_until=now()-interval'1 second'WHERE job_id=$1",
    [c.job_id],
  );
  const n = sent.length;
  await service.process(await claim());
  expect(sent.length).toBe(n);
  expect(
    (
      await db.root.query(
        "SELECT state FROM notification_deliveries WHERE id=$1",
        [c.job_id],
      )
    ).rows[0].state,
  ).toBe("dead");
  expect(
    (
      await db.root.query(
        "SELECT state FROM notification_journal WHERE job_id=$1",
        [c.job_id],
      )
    ).rows[0].state,
  ).toBe("unknown");
});
test("stop during actual committed metadata claim drains and releases only its owned fenced lease", async () => {
  const f = await fixture();
  await optin(f.actor);
  await schedule(f);
  let release: () => void = () => {},
    claimed: any;
  const worker = new NotificationService(db.pool, port, {
    masterKey: db.config.masterKey,
    publicUrl: "http://localhost:4000",
  });
  const delayed = {
    query: async () => {
      const result = await db.jobs.query(
        "SELECT *FROM claim_notification_job()",
      );
      claimed = result.rows[0];
      await new Promise<void>((r) => {
        release = r;
      });
      return result;
    },
  } as unknown as import("pg").Pool;
  const ticking = worker.tick(delayed);
  await waitUntil(async () => !!claimed);
  let stopped = false;
  const stopping = worker.stop().then(() => {
    stopped = true;
  });
  await new Promise((r) => setTimeout(r, 30));
  expect(stopped).toBe(false);
  release();
  await Promise.all([stopping, ticking]);
  const next = await claim();
  expect(next.job_id).toBe(claimed.job_id);
  expect(next.fence).toBeGreaterThan(claimed.fence);
  await service.process(next);
});
test("two independent workers actually run8fake effects at2perworkspace with no tenant transaction held", async () => {
  const fs = await Promise.all(Array.from({ length: 5 }, () => fixture()));
  for (const f of fs) {
    await optin(f.actor);
    await f.chat.sendMessage(f.visitor, f.conversation.id, {
      body: "Second backlog event",
      client_message_id: randomUUID(),
      attachment_ids: [],
    });
    await withTenant(db.pool, f.actor.workspaceId, async (tx) => {
      for (const e of (
        await tx.query("SELECT *FROM outbox_events WHERE aggregate_id=$1", [
          f.conversation.id,
        ])
      ).rows)
        await service.schedule(tx, e);
    });
  }
  const running: Array<any> = [],
    signals: AbortSignal[] = [];
  const fake = {
    ...port,
    email: async (
      input: any,
      signal: AbortSignal,
    ): Promise<NotificationResult> => {
      running.push(input);
      signals.push(signal);
      return new Promise(() => {});
    },
  };
  const a = new NotificationService(db.pool, fake, {
      masterKey: db.config.masterKey,
      publicUrl: "http://localhost:4000",
    }),
    b = new NotificationService(db.pool, fake, {
      masterKey: db.config.masterKey,
      publicUrl: "http://localhost:4000",
    });
  try {
    await Promise.all([a.tick(db.jobs), b.tick(db.jobs)]);
    await waitUntil(async () => running.length === 8);
    expect(
      (
        await db.root.query(
          "SELECT count(*)FROM notification_jobs WHERE lease_until>clock_timestamp()",
        )
      ).rows[0].count,
    ).toBe("8");
    const counts = new Map<string, number>();
    for (const job of running)
      counts.set(job.site_id, (counts.get(job.site_id) ?? 0) + 1);
    expect([...counts.values()].every((n) => n <= 2)).toBe(true);
    expect(counts.size).toBe(5);
    expect(
      (
        await db.root.query(
          "SELECT count(*)FROM pg_stat_activity WHERE datname=current_database()AND usename='osc_tenant'AND state='idle in transaction'",
        )
      ).rows[0].count,
    ).toBe("0");
  } finally {
    await Promise.all([a.stop(), b.stop()]);
  }
  expect(signals.every((s) => s.aborted)).toBe(true);
  for (const f of fs)
    await withTenant(db.pool, f.actor.workspaceId, (tx) =>
      tx.query(
        "UPDATE notification_deliveries SET state='suppressed'WHERE state='queued'",
      ),
    );
});
test("old push410 cannot poison a newer valid device on the same member/channel", async () => {
  const f = await fixture(),
    session = await sessionFor(f.actor),
    oldInput = pushInput(),
    newInput = pushInput();
  const old = await prefs.subscribe(f.actor, session, oldInput);
  await new Promise((r) => setTimeout(r, 10));
  const good = await prefs.subscribe(f.actor, session, newInput);
  await prefs.update(f.actor, {
    expected_version: 1,
    channels: { email: false, push: true },
  });
  await schedule(f);
  const c = await claim(),
    calls: string[] = [];
  const multi = new NotificationService(
    db.pool,
    {
      ...port,
      push: async (input) => {
        calls.push(input.subscription.endpoint);
        return input.subscription.endpoint === oldInput.endpoint
          ? { status: "permanent", code: "INVALID_DESTINATION" }
          : { status: "sent" };
      },
    },
    { masterKey: db.config.masterKey, publicUrl: "http://localhost:4000" },
  );
  await multi.process(c);
  await multi.stop();
  expect(calls).toEqual([oldInput.endpoint, newInput.endpoint]);
  const subs = await prefs.subscriptions(f.actor, session);
  expect(subs.find((s) => s.id === old.id)?.revoked_at).not.toBeNull();
  expect(subs.find((s) => s.id === good.id)?.revoked_at).toBeNull();
  expect(
    (
      await db.root.query(
        "SELECT state FROM notification_deliveries WHERE id=$1",
        [c.job_id],
      )
    ).rows[0].state,
  ).toBe("sent");
  expect(
    (
      await db.root.query(
        "SELECT state FROM notification_journal WHERE job_id=$1",
        [c.job_id],
      )
    ).rows[0].state,
  ).toBe("sent");
});
