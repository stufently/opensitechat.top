import { randomUUID, createHmac } from "node:crypto";
import { beforeAll, afterAll, test, expect } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
const db = attachmentDatabase();
beforeAll(() => db.start());
afterAll(() => db.stop());
async function telegram() {
  const module = await import(
    "../../packages/domain/src/integrations/telegram.js"
  ).catch(() => ({}) as any);
  expect(
    typeof module.TelegramService,
    "Telegram connection service exists",
  ).toBe("function");
  return new module.TelegramService(db.pool, db.auth, {
    hashingKey: db.config.hashingKey,
    masterKey: db.config.masterKey,
  });
}
async function ownership() {
  const module = await import(
    "../../packages/domain/src/workspaces/ownership.js"
  ).catch(() => ({}) as any);
  expect(
    typeof module.OwnershipService,
    "Ownership transfer service exists",
  ).toBe("function");
  return new module.OwnershipService(db.pool, {
    hashingKey: db.config.hashingKey,
  });
}
test("Telegram code is keyed, ten minute, workspace/member scoped and consumed exactly once across replicas", async () => {
  const t = await telegram(),
    a = (await db.member()).actor;
  const issued = await t.issueCode(a, { kind: "private" });
  const row = (
    await db.root.query("SELECT * FROM telegram_codes WHERE id=$1", [issued.id])
  ).rows[0];
  expect(row.code_hash).toBe(
    createHmac("sha256", db.config.hashingKey)
      .update(issued.code)
      .digest("hex"),
  );
  expect(Date.parse(issued.expires_at) - row.created_at.getTime()).toBe(600000);
  const results = await Promise.allSettled([
    t.connect(issued.code, { id: "123", type: "private" }),
    (await telegram()).connect(issued.code, { id: "123", type: "private" }),
  ]);
  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((x) => x.status === "rejected")).toHaveLength(1);
  const listed = await t.list(a);
  expect(listed).toHaveLength(1);
  expect(JSON.stringify(listed)).not.toContain("123");
  expect(JSON.stringify(listed)).not.toContain(issued.code);
  expect(await t.list((await db.member()).actor)).toEqual([]);
  await t.revoke(a, listed[0].id);
  expect((await t.list(a))[0].revoked_at).not.toBeNull();
});
test("Telegram expires, rejects wrong chat kind, current-role changes and removed issuers", async () => {
  const t = await telegram(),
    owner = (await db.member()).actor,
    agent = (await db.member("agent", owner.workspaceId)).actor;
  await expect(t.issueCode(agent, { kind: "group" })).rejects.toMatchObject({
    status: 403,
  });
  const privateCode = await t.issueCode(agent, { kind: "private" });
  await expect(
    t.connect(privateCode.code, { id: "-1001", type: "supergroup" }),
  ).rejects.toMatchObject({ code: "TELEGRAM_CODE_INVALID" });
  await db.root.query(
    "UPDATE telegram_codes SET expires_at=now()-interval'1 second' WHERE id=$1",
    [privateCode.id],
  );
  await expect(
    t.connect(privateCode.code, { id: "123", type: "private" }),
  ).rejects.toMatchObject({ code: "TELEGRAM_CODE_INVALID" });
  const admin = (await db.member("admin", owner.workspaceId)).actor,
    group = await t.issueCode(admin, { kind: "group" });
  await new WorkspacesService(db.pool).changeMembership(
    owner,
    admin.membershipId,
    { role: "agent" },
  );
  await expect(
    t.connect(group.code, { id: "-1001", type: "supergroup" }),
  ).rejects.toMatchObject({ code: "TELEGRAM_CODE_INVALID" });
  const removed = await t.issueCode(agent, { kind: "private" });
  await new WorkspacesService(db.pool).removeMembership(
    owner,
    agent.membershipId,
  );
  await expect(
    t.connect(removed.code, { id: "123", type: "private" }),
  ).rejects.toMatchObject({ code: "TELEGRAM_CODE_INVALID" });
});
test("ownership tokens have 24h expiry and concurrent acceptance atomically retains one owner and rejects replay", async () => {
  const o = await ownership(),
    owner = (await db.member()).actor,
    target = (await db.member("agent", owner.workspaceId)).actor;
  const issued = await o.request(owner, {
    target_membership_id: target.membershipId,
  });
  const row = (
    await db.root.query("SELECT * FROM ownership_transfers WHERE id=$1", [
      issued.id,
    ])
  ).rows[0];
  expect(Date.parse(issued.expires_at) - row.created_at.getTime()).toBe(
    86400000,
  );
  expect(row.token_hash).toBe(
    createHmac("sha256", db.config.hashingKey)
      .update(issued.token)
      .digest("hex"),
  );
  expect(JSON.stringify(await o.list(owner))).not.toContain(issued.token);
  const results = await Promise.allSettled([
    o.accept(target, { token: issued.token }),
    (await ownership()).accept(target, { token: issued.token }),
  ]);
  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(results.find((x) => x.status === "rejected")).toMatchObject({
    reason: { code: "OWNERSHIP_TRANSFER_USED" },
  });
  expect(
    (
      await db.root.query(
        "SELECT id,role FROM memberships WHERE workspace_id=$1 ORDER BY role",
        [owner.workspaceId],
      )
    ).rows,
  ).toEqual([
    { id: owner.membershipId, role: "admin" },
    { id: target.membershipId, role: "owner" },
  ]);
  await expect(
    new WorkspacesService(db.pool).removeMembership(
      { ...target, role: "owner" },
      target.membershipId,
    ),
  ).rejects.toMatchObject({ code: "LAST_OWNER" });
  expect(
    JSON.stringify(
      (
        await db.root.query(
          "SELECT * FROM audit_events WHERE workspace_id=$1",
          [owner.workspaceId],
        )
      ).rows,
    ),
  ).not.toContain(issued.token);
});
test("ownership rejects wrong target, cross workspace, expired, suspended and no longer owner issuer", async () => {
  const o = await ownership(),
    owner = (await db.member()).actor,
    target = (await db.member("agent", owner.workspaceId)).actor,
    wrong = (await db.member("agent", owner.workspaceId)).actor;
  const first = await o.request(owner, {
    target_membership_id: target.membershipId,
  });
  await expect(o.accept(wrong, { token: first.token })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(
    o.accept((await db.member()).actor, { token: first.token }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    o.request(owner, {
      target_membership_id: (await db.member()).actor.membershipId,
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  const second = await o.request(owner, {
    target_membership_id: target.membershipId,
  });
  await expect(o.accept(target, { token: first.token })).rejects.toMatchObject({
    code: "OWNERSHIP_TRANSFER_INVALID",
  });
  await db.root.query(
    "UPDATE ownership_transfers SET expires_at=now()-interval'1 second' WHERE id=$1",
    [second.id],
  );
  await expect(o.accept(target, { token: second.token })).rejects.toMatchObject(
    { code: "OWNERSHIP_TRANSFER_INVALID" },
  );
  const third = await o.request(owner, {
    target_membership_id: target.membershipId,
  });
  await db.root.query("UPDATE memberships SET role='admin' WHERE id=$1", [
    owner.membershipId,
  ]);
  await expect(o.accept(target, { token: third.token })).rejects.toMatchObject({
    code: "OWNERSHIP_TRANSFER_INVALID",
  });
  await db.root.query("UPDATE memberships SET role='owner' WHERE id=$1", [
    owner.membershipId,
  ]);
  await new WorkspacesService(db.pool).removeMembership(
    owner,
    target.membershipId,
  );
  await expect(
    o.request(owner, { target_membership_id: target.membershipId }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});
import { NotificationService } from "../../packages/domain/src/notifications/service.js";
import { PreferencesService } from "../../packages/domain/src/notifications/preferences.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { createNotificationPort } from "../../packages/adapters/src/notifications.js";
import type { NotificationPort } from "../../packages/domain/src/ports/notifications.js";
async function conversation(actor: any) {
  const site = await new WorkspacesService(db.pool).createSite(actor, {
    name: "Telegram",
    origin: "http://localhost:4000",
  });
  const v = new VisitorService(db.pool, db.auth, db.config);
  const visitor = await v.authenticate(
    (await v.createSession(site.public_key, "http://localhost:4000")).token,
  );
  const chat = new ConversationsService(db.pool);
  const c = await chat.createConversation(
    visitor,
    {
      first_message: {
        body: "SECRET CUSTOMER TEXT",
        client_message_id: randomUUID(),
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  return { site, visitor, chat, c };
}
function fakePort(sent: any[]): NotificationPort {
  return {
    capabilities: { email: false, push: false, telegram: true },
    allowsPushEndpoint: () => false,
    email: async () => ({ status: "sent" }),
    push: async () => ({ status: "sent" }),
    telegram: async (input) => {
      if (await input.preSend()) sent.push(input);
      return { status: "sent" };
    },
  };
}
function preferences(port: NotificationPort) {
  return new PreferencesService(db.pool, {
    masterKey: db.config.masterKey,
    capabilities: port.capabilities,
  });
}
async function telegramOptin(prefs: PreferencesService, actor: any) {
  await prefs.update(actor, {
    expected_version: 1,
    channels: { email: false, push: false, telegram: true },
  });
}
async function scheduleTelegram(
  service: NotificationService,
  actor: any,
  id: string,
) {
  return withTenant(db.pool, actor.workspaceId, async (tx) => {
    const events = (
      await tx.query(
        "SELECT * FROM outbox_events WHERE aggregate_id=$1 AND event_type='message.created'",
        [id],
      )
    ).rows;
    for (const e of events) await service.schedule(tx, e);
    return events[0];
  });
}
async function drain(service: NotificationService) {
  for (let i = 0; i < 20; i++) {
    const c = (await db.jobs.query("SELECT * FROM claim_notification_job()"))
      .rows[0];
    if (!c) return;
    await service.process(c);
  }
  throw Error("Unexpected notification backlog");
}
test("Telegram channel uses strict preferences, unique group destination/event and private member recipients without customer text", async () => {
  const t = await telegram(),
    owner = (await db.member()).actor,
    admin = (await db.member("admin", owner.workspaceId)).actor,
    agent = (await db.member("agent", owner.workspaceId)).actor;
  const sent: any[] = [],
    port = fakePort(sent),
    prefs = preferences(port),
    service = new NotificationService(db.pool, port, {
      masterKey: db.config.masterKey,
      publicUrl: db.config.publicUrl,
    });
  try {
    await telegramOptin(prefs, owner);
    await telegramOptin(prefs, admin);
    await telegramOptin(prefs, agent);
    const group = await t.issueCode(owner, { kind: "group" }),
      privateCode = await t.issueCode(agent, { kind: "private" });
    await t.connect(group.code, { id: "-1001001", type: "supergroup" });
    await t.connect(privateCode.code, { id: "7654321", type: "private" });
    const again = await t.issueCode(owner, { kind: "group" });
    await t.connect(again.code, { id: "-1001001", type: "supergroup" });
    const f = await conversation(owner);
    const e = await scheduleTelegram(service, owner, f.c.conversation.id);
    await scheduleTelegram(service, owner, f.c.conversation.id);
    const rows = (
      await db.root.query(
        "SELECT * FROM notification_deliveries WHERE workspace_id=$1 AND channel='telegram'",
        [owner.workspaceId],
      )
    ).rows;
    expect(rows).toHaveLength(2);
    await drain(service);
    expect(sent).toHaveLength(2);
    expect(sent.map((x) => x.destination).sort()).toEqual([
      "-1001001",
      "7654321",
    ]);
    for (const input of sent) {
      expect(Object.keys(input).sort()).toEqual([
        "dashboard_url",
        "destination",
        "event_id",
        "preSend",
        "type",
      ]);
      expect(input.event_id).toBe(e.id);
      expect(JSON.stringify(input)).not.toContain("SECRET CUSTOMER TEXT");
    }
    await withTenant(db.pool, owner.workspaceId, async (tx) => {
      await expect(
        tx.query(
          "UPDATE notification_deliveries SET channel='fax' WHERE id=$1",
          [rows[0].id],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });
  } finally {
    await service.stop();
  }
});
test("Telegram suppresses removed or downgraded group issuers and revoked private destinations before physical delivery", async () => {
  const t = await telegram(),
    owner = (await db.member()).actor,
    admin = (await db.member("admin", owner.workspaceId)).actor,
    agent = (await db.member("agent", owner.workspaceId)).actor;
  const sent: any[] = [],
    port = fakePort(sent),
    prefs = preferences(port),
    service = new NotificationService(db.pool, port, {
      masterKey: db.config.masterKey,
      publicUrl: db.config.publicUrl,
    });
  try {
    await telegramOptin(prefs, admin);
    await telegramOptin(prefs, agent);
    const group = await t.connect(
      (await t.issueCode(admin, { kind: "group" })).code,
      { id: "-1001002", type: "group" },
    );
    const privateChat = await t.connect(
      (await t.issueCode(agent, { kind: "private" })).code,
      { id: "7654322", type: "private" },
    );
    const f = await conversation(owner);
    await scheduleTelegram(service, owner, f.c.conversation.id);
    await new WorkspacesService(db.pool).changeMembership(
      owner,
      admin.membershipId,
      { role: "agent" },
    );
    await t.revoke(agent, privateChat.id);
    await drain(service);
    expect(sent).toEqual([]);
    expect(
      (
        await db.root.query(
          "SELECT state FROM notification_deliveries WHERE workspace_id=$1",
          [owner.workspaceId],
        )
      ).rows.map((x) => x.state),
    ).toEqual(["suppressed", "suppressed"]);
    await expect(t.revoke(agent, group.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  } finally {
    await service.stop();
  }
});
test("Telegram unavailable capability rejects opt-in while legacy fake ports still work", async () => {
  const actor = (await db.member()).actor,
    port = createNotificationPort(db.config),
    prefs = preferences(port);
  expect(port.capabilities.telegram).toBe(false);
  await expect(telegramOptin(prefs, actor)).rejects.toMatchObject({
    code: "CHANNEL_UNAVAILABLE",
  });
  await expect(
    prefs.update(actor, {
      expected_version: 1,
      channels: { email: false, push: false, telegram: true, fax: true } as any,
    }),
  ).rejects.toMatchObject({ code: "INVALID_PREFERENCES" });
});
test("ownership target membership barrier preserves PostgreSQL microseconds", async () => {
  const o = await ownership(),
    owner = (await db.member()).actor,
    target = (await db.member("agent", owner.workspaceId)).actor;
  await db.root.query(
    "UPDATE memberships SET updated_at='2026-10-12T01:02:03.123456Z' WHERE id=$1",
    [target.membershipId],
  );
  const transfer = await o.request(owner, {
    target_membership_id: target.membershipId,
  });
  expect(
    (
      await db.root.query(
        "SELECT target_barrier::text FROM ownership_transfers WHERE id=$1",
        [transfer.id],
      )
    ).rows[0].target_barrier,
  ).toContain("123456");
  await db.root.query(
    "UPDATE memberships SET updated_at='2026-10-12T01:02:03.123789Z' WHERE id=$1",
    [target.membershipId],
  );
  await expect(
    o.accept(target, { token: transfer.token }),
  ).rejects.toMatchObject({ code: "OWNERSHIP_TRANSFER_INVALID" });
});
import { Writable, PassThrough } from "node:stream";
import type { PushRequest } from "../../packages/adapters/src/notifications.js";
function telegramTransport(
  status: number,
  responseBody: string,
  calls: any[],
): PushRequest {
  return (url, options, callback) => {
    const chunks: Buffer[] = [];
    const req = new Writable({
      write(chunk, _encoding, done) {
        chunks.push(Buffer.from(chunk));
        done();
      },
      final(done) {
        calls.push({ url, options, body: Buffer.concat(chunks).toString() });
        queueMicrotask(() => {
          const response = new PassThrough();
          Object.assign(response, { statusCode: status });
          callback(response as any);
          response.end(responseBody);
        });
        done();
      },
    });
    return req as any;
  };
}
test("Telegram adapter fixes host, excludes customer fields, rechecks authority and returns finite redacted outcomes", async () => {
  const calls: any[] = [],
    config = {
      ...db.config,
      telegram: {
        botToken: "123:fake-test-token",
        botUsername: "test_bot",
        webhookSecret: "x".repeat(32),
      },
    };
  const input = {
    event_id: randomUUID(),
    type: "message.created" as const,
    dashboard_url: "http://localhost:4000/inbox",
    destination: "123456",
    preSend: async () => true,
    body: "SECRET CUSTOMER",
    contact: "SECRET CONTACT",
  };
  const port = createNotificationPort(config, {
    telegramRequest: telegramTransport(200, '{"ok":true}', calls),
  });
  expect(await port.telegram!(input, new AbortController().signal)).toEqual({
    status: "sent",
  });
  expect(calls).toHaveLength(1);
  expect(calls[0].url.origin).toBe("https://api.telegram.org");
  expect(calls[0].url.pathname).toBe("/bot123:fake-test-token/sendMessage");
  expect(calls[0].options.agent).toBe(false);
  expect(calls[0].body).toContain(input.event_id);
  expect(calls[0].body).not.toContain("SECRET");
  expect(
    await port.telegram!(
      { ...input, preSend: async () => false },
      new AbortController().signal,
    ),
  ).toEqual({ status: "permanent", code: "INVALID_DESTINATION" });
  expect(calls).toHaveLength(1);
  for (const [status, body, result] of [
    [302, "SECRET REDIRECT", { status: "permanent", code: "REJECTED" }],
    [429, "SECRET RETRY", { status: "transient", code: "REJECTED" }],
    [
      200,
      '{"ok":false,"error_code":403,"description":"SECRET"}',
      { status: "permanent", code: "INVALID_DESTINATION" },
    ],
    [200, "X".repeat(4097), { status: "unknown", code: "TRANSPORT_FAILURE" }],
  ] as const) {
    const p = createNotificationPort(config, {
      telegramRequest: telegramTransport(status, body, calls),
    });
    expect(await p.telegram!(input, new AbortController().signal)).toEqual(
      result,
    );
  }
  const canceled = new AbortController();
  canceled.abort();
  expect(await port.telegram!(input, canceled.signal)).toEqual({
    status: "unknown",
    code: "TIMEOUT",
  });
});
test("Telegram rechecks revocation inside adapter preparation and suppresses without physical message", async () => {
  const owner = (await db.member()).actor,
    t = await telegram(),
    sent: any[] = [];
  let revoke: () => Promise<any> = async () => {},
    prepared = false;
  const port = fakePort(sent);
  port.telegram = async (input) => {
    prepared = true;
    await revoke();
    if (await input.preSend()) sent.push(input);
    return { status: "sent" };
  };
  const prefs = preferences(port);
  await telegramOptin(prefs, owner);
  const connection = await t.connect(
    (await t.issueCode(owner, { kind: "private" })).code,
    { id: "7854321", type: "private" },
  );
  const service = new NotificationService(db.pool, port, {
    masterKey: db.config.masterKey,
    publicUrl: db.config.publicUrl,
  });
  try {
    const f = await conversation(owner);
    await scheduleTelegram(service, owner, f.c.conversation.id);
    revoke = () => t.revoke(owner, connection.id);
    await drain(service);
    expect(prepared).toBe(true);
    expect(sent).toEqual([]);
    expect(
      (
        await db.root.query(
          "SELECT state FROM notification_deliveries WHERE workspace_id=$1",
          [owner.workspaceId],
        )
      ).rows[0].state,
    ).toBe("suppressed");
  } finally {
    await service.stop();
  }
});
test("Telegram quiet hours defer before attempts and failures use existing retry, journal and admin retry", async () => {
  const t = await telegram(),
    owner = (await db.member()).actor,
    sent: any[] = [],
    port = fakePort(sent),
    prefs = preferences(port);
  await telegramOptin(prefs, owner);
  await t.connect((await t.issueCode(owner, { kind: "private" })).code, {
    id: "7854322",
    type: "private",
  });
  const now = new Date(),
    start = new Date(now.getTime() - 3600000).toISOString().slice(11, 16),
    end = new Date(now.getTime() + 3600000).toISOString().slice(11, 16);
  await prefs.update(owner, {
    expected_version: 2,
    quiet_hours: { timezone: "UTC", start, end },
  });
  const service = new NotificationService(db.pool, port, {
    masterKey: db.config.masterKey,
    publicUrl: db.config.publicUrl,
  });
  try {
    const f = await conversation(owner);
    await scheduleTelegram(service, owner, f.c.conversation.id);
    const c = (await db.jobs.query("SELECT * FROM claim_notification_job()"))
      .rows[0];
    await service.process(c);
    let row = (
      await db.root.query("SELECT * FROM notification_deliveries WHERE id=$1", [
        c.job_id,
      ])
    ).rows[0];
    expect(row.attempts).toBe(0);
    expect(row.state).toBe("queued");
    expect(row.due_at.getTime()).toBeGreaterThan(now.getTime());
    expect(sent).toEqual([]);
    await prefs.update(owner, { expected_version: 3, quiet_hours: null });
    port.telegram = async () => ({
      status: "transient",
      code: "TRANSPORT_FAILURE",
    });
    const delays = [60, 300, 1800, 7200, 43200];
    for (let i = 1; i <= 6; i++) {
      await withTenant(db.pool, owner.workspaceId, (tx) =>
        tx.query(
          "UPDATE notification_deliveries SET due_at=clock_timestamp() WHERE id=$1",
          [c.job_id],
        ),
      );
      const claim = (
        await db.jobs.query("SELECT * FROM claim_notification_job()")
      ).rows[0];
      const before = Date.now();
      await service.process(claim);
      row = (
        await db.root.query(
          "SELECT * FROM notification_deliveries WHERE id=$1",
          [c.job_id],
        )
      ).rows[0];
      expect(row.attempts).toBe(i);
      expect(row.state).toBe(i === 6 ? "dead" : "queued");
      if (i < 6)
        expect(row.due_at.getTime() - before).toBeGreaterThanOrEqual(
          delays[i - 1]! * 1000,
        );
    }
    const journal = (
      await db.root.query(
        "SELECT * FROM notification_journal WHERE job_id=$1",
        [c.job_id],
      )
    ).rows;
    expect(journal).toHaveLength(6);
    expect(
      journal.every(
        (x) => x.state === "failed" && x.error_code === "TRANSPORT_FAILURE",
      ),
    ).toBe(true);
    expect(JSON.stringify(journal)).not.toMatch(/7854322|SECRET CUSTOMER/);
    await prefs.retry(owner, c.job_id);
    port.telegram = fakePort(sent).telegram;
    await drain(service);
    expect(sent).toHaveLength(1);
  } finally {
    await service.stop();
  }
});
test("ownership revoke and target state changes reject acceptance; pending invites must be accepted first", async () => {
  const o = await ownership(),
    owner = (await db.member()).actor,
    target = (await db.member("agent", owner.workspaceId)).actor,
    ws = new WorkspacesService(db.pool);
  await expect(
    o.request(target, { target_membership_id: owner.membershipId }),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    o.request(owner, { target_membership_id: owner.membershipId }),
  ).rejects.toMatchObject({ code: "INVALID_OWNERSHIP_TRANSFER" });
  const invite = await ws.invite(owner, {
    email: "pending@example.test",
    role: "agent",
  });
  await expect(
    o.request(owner, { target_membership_id: invite.id }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  const first = await o.request(owner, {
    target_membership_id: target.membershipId,
  });
  expect((await o.list(target))[0].id).toBe(first.id);
  await o.revoke(owner, first.id);
  await expect(o.accept(target, { token: first.token })).rejects.toMatchObject({
    code: "OWNERSHIP_TRANSFER_INVALID",
  });
  const second = await o.request(owner, {
    target_membership_id: target.membershipId,
  });
  await ws.removeMembership(owner, target.membershipId);
  await expect(o.accept(target, { token: second.token })).rejects.toMatchObject(
    { code: "NOT_FOUND" },
  );
});
test("Telegram persistence enforces tenant isolation and encrypted destinations", async () => {
  const t = await telegram(),
    owner = (await db.member()).actor,
    other = (await db.member()).actor;
  const connection = await t.connect(
    (await t.issueCode(owner, { kind: "private" })).code,
    { id: "7854323", type: "private" },
  );
  const row = (
    await db.root.query("SELECT * FROM telegram_connections WHERE id=$1", [
      connection.id,
    ])
  ).rows[0];
  expect(row.sealed).not.toContain("7854323");
  expect(row.destination_hash).not.toContain("7854323");
  await withTenant(db.pool, other.workspaceId, async (tx) =>
    expect(
      (
        await tx.query("SELECT * FROM telegram_connections WHERE id=$1", [
          connection.id,
        ])
      ).rows,
    ).toEqual([]),
  );
  await expect(t.revoke(other, connection.id)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  for (const table of [
    "telegram_codes",
    "telegram_connections",
    "ownership_transfers",
  ]) {
    const catalog = (
      await db.root.query(
        "SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid=$1::regclass",
        [table],
      )
    ).rows[0];
    expect(catalog).toEqual({
      relrowsecurity: true,
      relforcerowsecurity: true,
    });
    await expect(db.jobs.query(`SELECT * FROM ${table}`)).rejects.toMatchObject(
      { code: "42501" },
    );
  }
});
test("runtime cannot rewrite Telegram destination associations or ownership token authority", async () => {
  const t = await telegram(),
    o = await ownership(),
    owner = (await db.member()).actor,
    target = (await db.member("agent", owner.workspaceId)).actor;
  const code = await t.issueCode(owner, { kind: "private" }),
    connection = await t.connect(code.code, { id: "7854324", type: "private" }),
    transfer = await o.request(owner, {
      target_membership_id: target.membershipId,
    });
  for (const [query, args] of [
    [
      "UPDATE telegram_connections SET membership_id=$2 WHERE id=$1",
      [connection.id, target.membershipId],
    ],
    [
      "UPDATE telegram_connections SET sealed=$2 WHERE id=$1",
      [connection.id, "tampered"],
    ],
    [
      "UPDATE telegram_codes SET issued_role=$2 WHERE id=$1",
      [code.id, "agent"],
    ],
    [
      "UPDATE ownership_transfers SET target_membership_id=$2 WHERE id=$1",
      [transfer.id, owner.membershipId],
    ],
  ] as const) {
    await expect(
      withTenant(db.pool, owner.workspaceId, (tx) =>
        tx.query(query, [...args]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  }
});
function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
test("Telegram stop drains every active pre-send database check and releases its client before returning", async () => {
  const owner = (await db.member()).actor,
    t = await telegram(),
    sent: any[] = [],
    port = fakePort(sent),
    prefs = preferences(port);
  await telegramOptin(prefs, owner);
  await t.connect((await t.issueCode(owner, { kind: "private" })).code, {
    id: "7854391",
    type: "private",
  });
  const blocker = await db.root.connect(),
    lockKey = parseInt(randomUUID().slice(0, 8), 16) % 2147483646;
  await blocker.query("SELECT pg_advisory_lock($1)", [lockKey]);
  await blocker.query("SELECT pg_advisory_lock($1)", [lockKey + 1]);
  const entered = deferred(),
    released = deferred(),
    secondReleased = deferred(),
    adapterFinished = deferred();
  let preSend = false,
    activePreSendClients = 0,
    startedChecks = 0,
    stopReturned = false,
    allowedAfterAbort: boolean | undefined;
  const pool = {
    connect: async () => {
      const client = await db.pool.connect();
      const query = client.query.bind(client),
        release = client.release.bind(client);
      let checkIndex: number | undefined;
      return new Proxy(client, {
        get(target, key, receiver) {
          if (key === "query")
            return async (...args: any[]) => {
              if (
                preSend &&
                checkIndex === undefined &&
                startedChecks < 2 &&
                String(args[0]).includes("notification_fence_current")
              ) {
                checkIndex = startedChecks++;
                activePreSendClients++;
                if (startedChecks === 2) entered.resolve();
                // Delay before the fence lock, so unrelated final accounting
                // cannot hide an untracked check by waiting on its row lock.
                await query("SELECT pg_advisory_xact_lock($1)", [
                  lockKey + checkIndex,
                ]);
              }
              return (query as any)(...args);
            };
          if (key === "release")
            return (...args: any[]) => {
              release(...args);
              if (checkIndex !== undefined) {
                activePreSendClients--;
                if (checkIndex === 1) secondReleased.resolve();
                if (activePreSendClients === 0) released.resolve();
              }
            };
          return Reflect.get(target, key, receiver);
        },
      });
    },
  } as unknown as import("pg").Pool;
  const service = new NotificationService(pool, port, {
    masterKey: db.config.masterKey,
    publicUrl: db.config.publicUrl,
  });
  port.telegram = async (input, signal) => {
    preSend = true;
    try {
      const checks = await Promise.all([input.preSend(), input.preSend()]);
      allowedAfterAbort = checks.some(Boolean);
      if (!signal.aborted && allowedAfterAbort) sent.push(input);
      return { status: "sent" };
    } finally {
      adapterFinished.resolve();
    }
  };
  let processing: Promise<void> | undefined,
    stopping: Promise<void> | undefined;
  try {
    const f = await conversation(owner);
    await scheduleTelegram(service, owner, f.c.conversation.id);
    const claim = (
      await db.jobs.query("SELECT * FROM claim_notification_job()")
    ).rows[0];
    processing = service.process(claim);
    await entered.promise;
    stopping = service.stop().then(() => {
      stopReturned = true;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    expect(activePreSendClients).toBe(2);
    expect(stopReturned).toBe(false);
    await blocker.query("SELECT pg_advisory_unlock($1)", [lockKey + 1]);
    await secondReleased.promise;
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    expect(activePreSendClients).toBe(1);
    expect(stopReturned).toBe(false);
    await blocker.query("SELECT pg_advisory_unlock($1)", [lockKey]);
    await released.promise;
    await Promise.all([processing, stopping]);
    await adapterFinished.promise;
    expect(activePreSendClients).toBe(0);
    expect(stopReturned).toBe(true);
    // A check that was already in flight is also denied after cancellation.
    expect(allowedAfterAbort).toBe(false);
    expect(sent).toEqual([]);
  } finally {
    await blocker.query("SELECT pg_advisory_unlock($1)", [lockKey]);
    await blocker.query("SELECT pg_advisory_unlock($1)", [lockKey + 1]);
    blocker.release();
    await adapterFinished.promise;
    await Promise.allSettled([processing, stopping, service.stop()]);
  }
});
test("Telegram callback deferred until after stop cannot acquire a client or send a physical message", async () => {
  const owner = (await db.member()).actor,
    t = await telegram(),
    sent: any[] = [],
    port = fakePort(sent),
    prefs = preferences(port);
  await telegramOptin(prefs, owner);
  await t.connect((await t.issueCode(owner, { kind: "private" })).code, {
    id: "7854392",
    type: "private",
  });
  let connections = 0,
    callback: (() => Promise<boolean>) | undefined;
  const pool = {
    connect: async () => {
      connections++;
      return db.pool.connect();
    },
  } as unknown as import("pg").Pool;
  const entered = deferred(),
    continueAdapter = deferred(),
    adapterFinished = deferred();
  const service = new NotificationService(pool, port, {
    masterKey: db.config.masterKey,
    publicUrl: db.config.publicUrl,
  });
  port.telegram = async (input, signal) => {
    callback = input.preSend;
    entered.resolve();
    await continueAdapter.promise;
    if (await input.preSend()) {
      if (!signal.aborted) sent.push(input);
    }
    adapterFinished.resolve();
    return { status: "sent" };
  };
  try {
    const f = await conversation(owner);
    await scheduleTelegram(service, owner, f.c.conversation.id);
    const processing = service.process(
      (await db.jobs.query("SELECT * FROM claim_notification_job()")).rows[0],
    );
    await entered.promise;
    await service.stop();
    await processing;
    const closedConnections = connections;
    expect(await callback!()).toBe(false);
    expect(connections).toBe(closedConnections);
    continueAdapter.resolve();
    await adapterFinished.promise;
    expect(connections).toBe(closedConnections);
    expect(sent).toEqual([]);
  } finally {
    continueAdapter.resolve();
    if (callback) await adapterFinished.promise;
    await service.stop();
  }
});
import { buildApp } from "../../apps/api/src/app.js";
import { PostgresOperations } from "../../scripts/operations/postgres.js";
import type { Member } from "../../packages/contracts/src/common.js";
async function installedOwner() {
  await db.root.query("DELETE FROM installation WHERE id=1");
  const app = await buildApp(db.config, new Map());
  try {
    const result = await app.inject({
      method: "POST",
      url: "/api/v1/setup",
      headers: { "x-setup-token": db.config.setupToken },
      payload: {
        email: `installation-owner-${randomUUID()}@example.test`,
        password: "Strong-fixture-password!42",
        name: "Installation Owner",
        workspace_name: "Installation",
      },
    });
    expect(result.statusCode).toBe(201);
    const installation = (
      await db.root.query("SELECT * FROM installation WHERE id=1")
    ).rows[0];
    const membership = (
      await db.auth.query(
        "SELECT * FROM auth_workspace_memberships WHERE workspace_id=$1 AND user_id=$2 AND state='active' AND role='owner'",
        [installation.workspace_id, installation.owner_id],
      )
    ).rows[0];
    const owner: Member = {
      kind: "member",
      workspaceId: installation.workspace_id,
      userId: installation.owner_id,
      membershipId: membership.id,
      role: "owner",
    };
    return { installation, owner };
  } finally {
    await app.close();
  }
}
function installedVerifier() {
  return new PostgresOperations(db.config.migrationUrl, async () => {
    throw Error("Verifier must not invoke external tools");
  });
}
test("installation verification survives real ownership transfer while setup owner remains provenance", async () => {
  const { installation, owner } = await installedOwner(),
    target = (await db.member("agent", owner.workspaceId)).actor,
    o = await ownership(),
    ops = installedVerifier();
  try {
    const manifest = await ops.migrations();
    await expect(ops.verify(manifest, true)).resolves.toBeUndefined();
    const transfer = await o.request(owner, {
      target_membership_id: target.membershipId,
    });
    await o.accept(target, { token: transfer.token });
    expect(
      (await db.root.query("SELECT owner_id FROM installation WHERE id=1"))
        .rows[0].owner_id,
    ).toBe(installation.owner_id);
    expect(
      (
        await db.root.query("SELECT role FROM memberships WHERE id=$1", [
          owner.membershipId,
        ])
      ).rows[0].role,
    ).toBe("admin");
    await expect(ops.verify(manifest, true)).resolves.toBeUndefined();
  } finally {
    await ops.close();
  }
});
test("installation verification requires provenance and a credentialed active Owner in its anchored workspace", async () => {
  const { installation, owner } = await installedOwner(),
    target = (await db.member("agent", owner.workspaceId)).actor,
    foreign = (await db.member()).actor,
    o = await ownership(),
    ops = installedVerifier();
  const credential = (
    await db.root.query(
      'SELECT id,password FROM account WHERE "userId"=$1 AND "providerId"=$2',
      [target.userId, "credential"],
    )
  ).rows[0];
  try {
    const transfer = await o.request(owner, {
      target_membership_id: target.membershipId,
    });
    await o.accept(target, { token: transfer.token });
    const manifest = await ops.migrations();
    const invalid = () =>
      expect(ops.verify(manifest, true)).rejects.toMatchObject({
        code: "VERIFICATION_FAILED",
      });
    for (const [sql, args, restore, restoreArgs] of [
      [
        "UPDATE installation SET owner_id=NULL WHERE id=1",
        [],
        "UPDATE installation SET owner_id=$1 WHERE id=1",
        [installation.owner_id],
      ],
      [
        "UPDATE memberships SET role='admin' WHERE id=$1",
        [target.membershipId],
        "UPDATE memberships SET role='owner' WHERE id=$1",
        [target.membershipId],
      ],
      [
        "UPDATE memberships SET state='suspended' WHERE id=$1",
        [target.membershipId],
        "UPDATE memberships SET state='active' WHERE id=$1",
        [target.membershipId],
      ],
      [
        "UPDATE account SET password=NULL WHERE id=$1",
        [credential.id],
        "UPDATE account SET password=$2 WHERE id=$1",
        [credential.id, credential.password],
      ],
      [
        "UPDATE account SET \"providerId\"='foreign-provider' WHERE id=$1",
        [credential.id],
        "UPDATE account SET \"providerId\"='credential' WHERE id=$1",
        [credential.id],
      ],
      [
        "UPDATE installation SET workspace_id=NULL WHERE id=1",
        [],
        "UPDATE installation SET workspace_id=$1 WHERE id=1",
        [installation.workspace_id],
      ],
    ] as const) {
      await db.root.query(sql, [...args]);
      try {
        await invalid();
      } finally {
        await db.root.query(restore, [...restoreArgs]);
      }
    }
    // A credentialed Owner elsewhere cannot satisfy the installation's own workspace gate.
    expect(foreign.workspaceId).not.toBe(installation.workspace_id);
    await db.root.query("UPDATE memberships SET role='admin' WHERE id=$1", [
      target.membershipId,
    ]);
    try {
      await invalid();
    } finally {
      await db.root.query("UPDATE memberships SET role='owner' WHERE id=$1", [
        target.membershipId,
      ]);
    }
    await db.root.query("DELETE FROM installation WHERE id=1");
    try {
      await invalid();
      await expect(ops.verify(manifest, false)).resolves.toBeUndefined();
    } finally {
      await db.root.query(
        "INSERT INTO installation(id,claim,owner_id,workspace_id,created_at)VALUES(1,$1,$2,$3,$4)",
        [
          installation.claim,
          installation.owner_id,
          installation.workspace_id,
          installation.created_at,
        ],
      );
    }
    await expect(ops.verify(manifest, true)).resolves.toBeUndefined();
  } finally {
    await ops.close();
  }
});
test("selfhost raw signup namespace stays denied while malformed other auth paths stay rejected", async () => {
  const app = await buildApp(db.config, new Map());
  try {
    for (const url of [
      "/api/auth/sign-up/email/",
      "/api/auth/sign-up/%65mail",
      "/api/auth/sign-up//email",
      "/api/auth/sign-up/\\email",
    ]) {
      const result = await app.inject({
        method: "POST",
        url,
        payload: {
          email: `denied-${randomUUID()}@example.test`,
          password: "Strong-fixture-password!42",
          name: "Denied",
        },
      });
      expect(result.statusCode).toBe(403);
      expect(result.json().error.code).toBe("SIGNUP_DISABLED");
    }
    for (const url of [
      "/api/auth/two-factor/verify-%74otp",
      "/api/auth/two-factor//verify-totp",
      "/api/auth/two-factor/\\verify-totp",
      "/api/auth/sign-in/%65mail",
    ]) {
      const result = await app.inject({ method: "POST", url, payload: {} });
      expect(result.statusCode).toBe(400);
      expect(result.json().error.code).toBe("INVALID_AUTH_PATH");
    }
  } finally {
    await app.close();
  }
});
