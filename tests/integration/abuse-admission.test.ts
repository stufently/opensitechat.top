import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { attachmentDatabase } from "../portability/helpers/database.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { AbuseAdmission } from "../../packages/domain/src/sites/abuse.js";

const db = attachmentDatabase();
const peer = new Pool({ connectionString: db.config.tenantUrl });
const first = new AbuseAdmission(db.pool, db.config.hashingKey);
const second = new AbuseAdmission(peer, db.config.hashingKey);
beforeAll(() => db.start(), 120_000);
afterAll(async () => {
  await peer.end();
  await db.stop();
}, 60_000);
async function fixture() {
  const { actor } = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(actor, {
    name: "Admission",
    origin: "https://admission.example.test",
  });
  const identity = new VisitorService(db.pool, db.auth, db.config);
  const visitor = await identity.authenticate(
    (
      await identity.createSession(
        site.public_key,
        "https://admission.example.test",
      )
    ).token,
  );
  return { actor, site, visitor, identity };
}
test("two independent connections admit exactly the thirtieth session; replay does not consume and persisted rows contain HMAC only", async () => {
  const f = await fixture();
  const input = {
    workspaceId: f.actor.workspaceId,
    siteId: f.site.id,
    action: "session" as const,
    attemptId: randomUUID(),
    clientIp: "198.51.100.23",
    origin: "https://admission.example.test",
  };
  expect((await first.checkAdmission(input)).allowed).toBe(true);
  for (let n = 0; n < 28; n++)
    expect(
      (await first.checkAdmission({ ...input, attemptId: randomUUID() }))
        .allowed,
    ).toBe(true);
  const results = await Promise.all([
    first.checkAdmission({ ...input, attemptId: randomUUID() }),
    second.checkAdmission({ ...input, attemptId: randomUUID() }),
  ]);
  expect(results.filter((x) => x.allowed)).toHaveLength(1);
  expect(results.find((x) => !x.allowed)).toMatchObject({
    reason: "session_ip",
    retry_after_seconds: expect.any(Number),
  });
  await expect(second.checkAdmission(input)).resolves.toMatchObject({
    allowed: true,
  });
  await expect(
    second.checkAdmission({ ...input, clientIp: "198.51.100.24" }),
  ).rejects.toMatchObject({ code: "ADMISSION_BINDING" });
  const stored = (
    await db.root.query(
      "SELECT scope,subject_key FROM abuse_subjects WHERE workspace_id=$1",
      [f.actor.workspaceId],
    )
  ).rows;
  expect(stored).toHaveLength(1);
  expect(stored[0].subject_key).toMatch(
    new RegExp(`^${f.site.id}:[a-f0-9]{64}$`),
  );
  expect(JSON.stringify(stored)).not.toContain(input.clientIp);
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int AS n FROM abuse_attempts WHERE workspace_id=$1",
        [f.actor.workspaceId],
      )
    ).rows[0].n,
  ).toBe(30);
});
test("conversation limits jointly enforce three per visitor, ten per IP and sixty per site", async () => {
  const f = await fixture();
  const base = {
    workspaceId: f.actor.workspaceId,
    siteId: f.site.id,
    action: "conversation" as const,
    clientIp: "198.51.100.23",
    origin: "https://admission.example.test",
  };
  const send = (visitorId: string, clientIp = base.clientIp) =>
    first.checkAdmission({
      ...base,
      visitorId,
      clientIp,
      attemptId: randomUUID(),
    });
  for (let n = 0; n < 3; n++)
    expect((await send(f.visitor.visitorId)).allowed).toBe(true);
  expect(await send(f.visitor.visitorId)).toMatchObject({
    allowed: false,
    reason: "conversation_visitor",
  });
  for (let batch = 0; batch < 3; batch++) {
    const v = await f.identity.authenticate(
      (await f.identity.createSession(f.site.public_key, base.origin)).token,
    );
    for (let n = 0; n < (batch === 2 ? 1 : 3); n++)
      expect((await send(v.visitorId)).allowed).toBe(true);
  }
  const another = await f.identity.authenticate(
    (await f.identity.createSession(f.site.public_key, base.origin)).token,
  );
  expect(await send(another.visitorId)).toMatchObject({
    allowed: false,
    reason: "conversation_ip",
  });
  // Real conversation admission charges the site budget, including prior ten.
  for (let n = 0; n < 50; n++) {
    const v = await f.identity.authenticate(
      (await f.identity.createSession(f.site.public_key, base.origin)).token,
    );
    expect((await send(v.visitorId, `198.51.100.${n + 40}`)).allowed).toBe(
      true,
    );
  }
  expect(await send(another.visitorId, "203.0.113.100")).toMatchObject({
    allowed: false,
    reason: "site",
  });
});
test("message burst five and rolling twenty are enforced; denied commands can retry after the window", async () => {
  const f = await fixture();
  const base = {
    workspaceId: f.actor.workspaceId,
    siteId: f.site.id,
    action: "message" as const,
    sessionId: f.visitor.sessionId,
    visitorId: f.visitor.visitorId,
    origin: "https://admission.example.test",
  };
  const send = (attemptId = randomUUID()) =>
    first.checkAdmission({ ...base, attemptId });
  for (let n = 0; n < 5; n++) expect((await send()).allowed).toBe(true);
  const blocked = randomUUID();
  expect(await send(blocked)).toMatchObject({
    allowed: false,
    reason: "message_burst",
  });
  for (let batch = 0; batch < 3; batch++) {
    await db.root.query(
      "UPDATE abuse_subjects SET tokens_at=clock_timestamp()-interval '20 seconds' WHERE workspace_id=$1 AND scope='message_session'",
      [f.actor.workspaceId],
    );
    for (let n = 0; n < 5; n++) expect((await send()).allowed).toBe(true);
  }
  await db.root.query(
    "UPDATE abuse_subjects SET tokens_at=clock_timestamp()-interval '20 seconds' WHERE workspace_id=$1 AND scope='message_session'",
    [f.actor.workspaceId],
  );
  expect(await send(blocked)).toMatchObject({
    allowed: false,
    reason: "message_window",
  });
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int AS n FROM abuse_attempts WHERE workspace_id=$1 AND attempt_id=$2",
        [f.actor.workspaceId, blocked],
      )
    ).rows[0].n,
  ).toBe(0);
  await db.root.query(
    "UPDATE abuse_hits SET at=clock_timestamp()-interval '61 seconds' WHERE workspace_id=$1",
    [f.actor.workspaceId],
  );
  expect((await send(blocked)).allowed).toBe(true);
});
test("maintenance is scoped, private counters cannot be reset by tenants and foreign site IDs are refused", async () => {
  const a = await fixture(),
    b = await fixture();
  for (const f of [a, b]) {
    await first.checkAdmission({
      workspaceId: f.actor.workspaceId,
      siteId: f.site.id,
      action: "session",
      attemptId: randomUUID(),
      clientIp: "198.51.100.23",
    });
    await db.root.query(
      "UPDATE abuse_subjects SET last_activity=clock_timestamp()-interval '25 hours' WHERE workspace_id=$1",
      [f.actor.workspaceId],
    );
    await db.root.query(
      "UPDATE abuse_hits SET at=clock_timestamp()-interval '25 hours' WHERE workspace_id=$1",
      [f.actor.workspaceId],
    );
    await db.root.query(
      "UPDATE abuse_attempts SET created_at=clock_timestamp()-interval '25 hours' WHERE workspace_id=$1",
      [f.actor.workspaceId],
    );
  }
  await expect(
    db.pool.query("SELECT abuse_admission_maintain()"),
  ).rejects.toMatchObject({ code: "42501" });
  await withTenant(db.pool, a.actor.workspaceId, (tx) =>
    tx.query("SELECT abuse_admission_maintain()"),
  );
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int AS n FROM abuse_subjects WHERE workspace_id=$1",
        [a.actor.workspaceId],
      )
    ).rows[0].n,
  ).toBe(0);
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int AS n FROM abuse_subjects WHERE workspace_id=$1",
        [b.actor.workspaceId],
      )
    ).rows[0].n,
  ).toBe(1);
  await expect(
    withTenant(db.pool, b.actor.workspaceId, (tx) =>
      tx.query("DELETE FROM abuse_subjects WHERE workspace_id=$1", [
        b.actor.workspaceId,
      ]),
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    first.checkAdmission({
      workspaceId: a.actor.workspaceId,
      siteId: b.site.id,
      action: "session",
      attemptId: randomUUID(),
      clientIp: "198.51.100.23",
    }),
  ).rejects.toMatchObject({ code: "SITE_UNAVAILABLE" });
});

test("actual job scheduling expires private metadata through tenant-bound worker and stop drains", async () => {
  const { AbuseMaintenanceWorker } = await import(
    "../../apps/worker/src/handlers/abuse.js"
  );
  const old = await fixture(),
    fresh = await fixture();
  for (const f of [old, fresh])
    await first.checkAdmission({
      workspaceId: f.actor.workspaceId,
      siteId: f.site.id,
      attemptId: randomUUID(),
      action: "session",
      clientIp: "8.8.8.8",
    });
  await db.root.query(
    "UPDATE abuse_subjects SET last_activity=now()-interval '25 hours' WHERE workspace_id=$1",
    [old.actor.workspaceId],
  );
  await db.root.query(
    "UPDATE abuse_hits SET at=now()-interval '25 hours' WHERE workspace_id=$1",
    [old.actor.workspaceId],
  );
  await db.root.query(
    "UPDATE abuse_attempts SET created_at=now()-interval '25 hours' WHERE workspace_id=$1",
    [old.actor.workspaceId],
  );
  const due = (
    await db.jobs.query("SELECT * FROM due_abuse_workspaces(40)")
  ).rows.map((r) => r.workspace_id);
  expect(due).toContain(old.actor.workspaceId);
  expect(due).not.toContain(fresh.actor.workspaceId);
  const worker = new AbuseMaintenanceWorker(
    db.jobs,
    db.pool,
    async () => false,
  );
  await worker.tick();
  await worker.stop();
  await worker.tick();
  for (const table of ["abuse_subjects", "abuse_hits", "abuse_attempts"]) {
    expect(
      (
        await db.root.query(`SELECT 1 FROM ${table} WHERE workspace_id=$1`, [
          old.actor.workspaceId,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await db.root.query(`SELECT 1 FROM ${table} WHERE workspace_id=$1`, [
          fresh.actor.workspaceId,
        ])
      ).rowCount,
    ).toBeGreaterThan(0);
  }
  await expect(
    db.pool.query("SELECT * FROM due_abuse_workspaces(40)"),
  ).rejects.toMatchObject({ code: "42501" });
});
