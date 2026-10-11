import { afterAll, beforeAll, expect, test } from "vitest";
import { createECDH, randomBytes } from "node:crypto";
import webPush from "web-push";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { buildApp } from "../../apps/api/src/app.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import {
  ScheduleService,
  DEFAULT_SCHEDULE,
} from "../../packages/domain/src/notifications/schedule.js";
import { PreferencesService } from "../../packages/domain/src/notifications/preferences.js";

const db = attachmentDatabase();
beforeAll(() => db.start());
afterAll(() => db.stop());
async function fixture() {
  const config = {
    ...db.config,
    pushVapid: {
      subject: "mailto:support@example.test",
      ...webPush.generateVAPIDKeys(),
    },
  };
  const owner = await memberFixture("owner", undefined, config),
    app = await buildApp(config, new Map());
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin: config.publicUrl },
    payload: { email: owner.email, password: owner.password },
  });
  expect(login.statusCode).toBe(200);
  const cookie = login.cookies.map((c) => `${c.name}=${c.value}`).join(";");
  return {
    config,
    owner,
    app,
    headers: { cookie, origin: config.publicUrl },
    prefix: `/api/v1/workspaces/${owner.actor.workspaceId}`,
  };
}
test("HTTP notification preferences, server presence and immutable schedule reject stale versions and agent writes", async () => {
  const f = await fixture();
  try {
    const initial = await f.app.inject({
      url: `${f.prefix}/notifications`,
      headers: f.headers,
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toMatchObject({
      version: 1,
      channels: { email: false, push: false },
      capabilities: { email: false, push: true },
      vapid_public_key: f.config.pushVapid.publicKey,
    });
    const patch = {
      expected_version: 1,
      channels: { email: false, push: true },
      quiet_hours: { timezone: "Europe/Berlin", start: "22:00", end: "08:00" },
    };
    expect(
      (
        await f.app.inject({
          method: "PATCH",
          url: `${f.prefix}/notifications`,
          headers: f.headers,
          payload: patch,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await f.app.inject({
          method: "PATCH",
          url: `${f.prefix}/notifications`,
          headers: f.headers,
          payload: patch,
        })
      ).statusCode,
    ).toBe(409);
    const online = await f.app.inject({
      method: "POST",
      url: `${f.prefix}/presence`,
      headers: f.headers,
      payload: { available: true },
    });
    expect(online.statusCode).toBe(200);
    expect(online.json()).toMatchObject({ available: true, online: true });
    expect(
      (
        await f.app.inject({
          method: "POST",
          url: `${f.prefix}/presence`,
          headers: f.headers,
          payload: { last_seen_at: "2099-01-01" },
        })
      ).statusCode,
    ).toBe(400);
    const site = await new WorkspacesService(db.pool).createSite(
      f.owner.actor,
      { name: "Schedule", origin: f.config.publicUrl },
    );
    const schedule = await f.app.inject({
      url: `${f.prefix}/sites/${site.id}/schedule`,
      headers: f.headers,
    });
    expect(schedule.statusCode).toBe(200);
    expect(schedule.json()).toMatchObject({ version: 1, timezone: "UTC" });
    expect(
      (
        await f.app.inject({
          method: "PATCH",
          url: `${f.prefix}/sites/${site.id}`,
          headers: f.headers,
          payload: {
            expected_version: 1,
            settings: {
              schedule: {
                timezone: "UTC",
                intervals: [{ day: 1, start: "09:00", end: "17:00" }],
              },
            },
          },
        })
      ).statusCode,
    ).toBe(400);
    const change = {
      expected_version: 1,
      timezone: "America/New_York",
      weekly: [{ day: 1, start: "09:00", end: "17:00" }],
      exceptions: [{ date: "2026-12-25", intervals: [] }],
    };
    expect(
      (
        await f.app.inject({
          method: "PUT",
          url: `${f.prefix}/sites/${site.id}/schedule`,
          headers: f.headers,
          payload: change,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await f.app.inject({
          method: "PUT",
          url: `${f.prefix}/sites/${site.id}/schedule`,
          headers: f.headers,
          payload: change,
        })
      ).statusCode,
    ).toBe(409);
    const agent = await memberFixture(
      "agent",
      f.owner.actor.workspaceId,
      f.config,
    );
    const agentLogin = await f.app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: { origin: f.config.publicUrl },
      payload: { email: agent.email, password: agent.password },
    });
    const agentHeaders = {
      origin: f.config.publicUrl,
      cookie: agentLogin.cookies.map((c) => `${c.name}=${c.value}`).join(";"),
    };
    expect(
      (
        await f.app.inject({
          method: "PUT",
          url: `${f.prefix}/sites/${site.id}/schedule`,
          headers: agentHeaders,
          payload: { ...change, expected_version: 2 },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await f.app.inject({
          url: `${f.prefix}/notifications/deliveries`,
          headers: agentHeaders,
        })
      ).statusCode,
    ).toBe(403);
  } finally {
    await f.app.close();
  }
});
test("push HTTP subscription exposes no endpoint/keys and sign-out removes session subscriptions", async () => {
  const f = await fixture();
  try {
    const curve = createECDH("prime256v1");
    curve.generateKeys();
    const subscription = {
      endpoint: "https://fcm.googleapis.com/fcm/send/http-fixture",
      keys: {
        p256dh: curve.getPublicKey().toString("base64url"),
        auth: randomBytes(16).toString("base64url"),
      },
    };
    const invalid = await f.app.inject({
      method: "POST",
      url: `${f.prefix}/notifications/subscriptions`,
      headers: f.headers,
      payload: { ...subscription, endpoint: "https://127.0.0.1/push" },
    });
    expect(invalid.statusCode).toBe(422);
    const saved = await f.app.inject({
      method: "POST",
      url: `${f.prefix}/notifications/subscriptions`,
      headers: f.headers,
      payload: subscription,
    });
    expect(saved.statusCode).toBe(201);
    expect(saved.json()).toHaveProperty("id");
    expect(saved.body).not.toContain("endpoint");
    expect(saved.body).not.toContain(subscription.keys.auth);
    const listed = await f.app.inject({
      url: `${f.prefix}/notifications/subscriptions`,
      headers: f.headers,
    });
    expect(listed.json().items).toHaveLength(1);
    const signout = await f.app.inject({
      method: "POST",
      url: "/api/auth/sign-out",
      headers: f.headers,
      payload: {},
    });
    expect(signout.statusCode).toBe(200);
    expect(
      (
        await db.root.query(
          "SELECT count(*)::int AS n FROM push_subscriptions WHERE membership_id=$1",
          [f.owner.actor.membershipId],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(
      (
        await f.app.inject({
          url: `${f.prefix}/notifications`,
          headers: f.headers,
        })
      ).statusCode,
    ).toBe(401);
  } finally {
    await f.app.close();
  }
});
test("widget projects working hours and fresh operator availability without exposing staff details, and still accepts offline messages", async () => {
  const f = await fixture();
  try {
    const site = await new WorkspacesService(db.pool).createSite(
      f.owner.actor,
      { name: "Offline", origin: f.config.publicUrl },
    );
    const visitorService = new VisitorService(db.pool, db.auth, f.config);
    const session = await visitorService.createSession(
      site.public_key,
      f.config.publicUrl,
    );
    const headers = {
      authorization: `Bearer ${session.token}`,
      origin: f.config.publicUrl,
    };
    const preferences = new PreferencesService(db.pool, {
      masterKey: f.config.masterKey,
      capabilities: { email: false, push: true },
    });
    const schedule = new ScheduleService(db.pool),
      original = await schedule.get(f.owner.actor, site.id);
    await schedule.save(f.owner.actor, site.id, {
      ...DEFAULT_SCHEDULE,
      expected_version: original.version,
      weekly: [],
    });
    const read = () => f.app.inject({ url: "/api/v1/widget/config", headers });
    expect((await read()).json().availability).toEqual({
      open: false,
      operators_online: false,
      next_open_at: null,
    });
    const offlineMessage = await f.app.inject({
      method: "POST",
      url: "/api/v1/widget/conversations",
      headers: { ...headers, "idempotency-key": crypto.randomUUID() },
      payload: {
        first_message: {
          client_message_id: crypto.randomUUID(),
          body: "Offline visitor request",
          attachment_ids: [],
        },
      },
    });
    expect(offlineMessage.statusCode).toBe(201);
    await schedule.save(f.owner.actor, site.id, {
      ...DEFAULT_SCHEDULE,
      expected_version: original.version + 1,
    });
    await preferences.presence(f.owner.actor, { available: true });
    const online = await read();
    expect(online.json().availability).toMatchObject({
      open: true,
      operators_online: true,
    });
    expect(online.body).not.toContain(f.owner.actor.membershipId);
    await db.root.query(
      "UPDATE memberships SET last_seen_at=now()-interval'61 seconds' WHERE id=$1",
      [f.owner.actor.membershipId],
    );
    expect((await read()).json().availability).toMatchObject({
      open: true,
      operators_online: false,
    });
  } finally {
    await f.app.close();
  }
});
