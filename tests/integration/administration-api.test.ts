import { afterAll, beforeAll, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import { applySetCookies } from "better-auth/cookies";
import { createHmac } from "node:crypto";
import { OwnershipService } from "../../packages/domain/src/workspaces/ownership.js";
import { buildApp } from "../../apps/api/src/app.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import type { Member } from "../../packages/contracts/src/common.js";

const db = attachmentDatabase();
let app: FastifyInstance, configured: FastifyInstance;
const password = "Strong-fixture-password!42";
beforeAll(async () => {
  await db.start();
  app = await buildApp(db.config, new Map());
  configured = await buildApp(
    {
      ...db.config,
      telegram: {
        botToken: `123456:${"A".repeat(32)}`,
        botUsername: "FixtureBot",
        webhookSecret: "S".repeat(40),
      },
    },
    new Map(),
  );
});
afterAll(async () => {
  await app?.close();
  await configured?.close();
  await db.stop();
});
async function login(actor: Member) {
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [actor.userId])
  ).rows[0].email;
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin: db.config.publicUrl },
    payload: { email, password },
  });
  expect(response.statusCode).toBe(200);
  const headers = new Headers();
  applySetCookies(headers, response.headers["set-cookie"] as string[]);
  return { cookie: headers.get("cookie")!, origin: db.config.publicUrl };
}
async function fixture() {
  const owner = (await db.member()).actor;
  const target = (await db.member("agent", owner.workspaceId)).actor;
  return {
    owner,
    target,
    headers: await login(owner),
    targetHeaders: await login(target),
    prefix: `/api/v1/workspaces/${owner.workspaceId}`,
  };
}
test("ownership transfer requires actual password reauthentication and target acceptance", async () => {
  const f = await fixture();
  const wrong = await app.inject({
    method: "POST",
    url: `${f.prefix}/ownership/transfers`,
    headers: f.headers,
    payload: {
      target_membership_id: f.target.membershipId,
      password: "wrong-password",
    },
  });
  expect(wrong.statusCode).toBe(401);
  const requested = await app.inject({
    method: "POST",
    url: `${f.prefix}/ownership/transfers`,
    headers: f.headers,
    payload: { target_membership_id: f.target.membershipId, password },
  });
  expect(requested.statusCode).toBe(201);
  expect(requested.headers["cache-control"]).toBe("no-store");
  const token = requested.json().token;
  expect(typeof token).toBe("string");
  const accepted = await app.inject({
    method: "POST",
    url: `${f.prefix}/ownership/accept`,
    headers: f.targetHeaders,
    payload: { token, password },
  });
  expect(accepted.statusCode).toBe(200);
  expect(
    (
      await db.root.query("SELECT role FROM memberships WHERE id=$1", [
        f.owner.membershipId,
      ])
    ).rows[0].role,
  ).toBe("admin");
  expect(
    (
      await db.root.query("SELECT role FROM memberships WHERE id=$1", [
        f.target.membershipId,
      ])
    ).rows[0].role,
  ).toBe("owner");
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${f.prefix}/ownership/accept`,
        headers: f.targetHeaders,
        payload: { token, password },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await app.inject({
        url: `${f.prefix}/ownership/transfers`,
        headers: f.targetHeaders,
      })
    ).body,
  ).not.toContain(token);
});
test("a SaaS Agent needs current-session factor proof before accepting Owner privileges", async () => {
  const f = await fixture();
  await db.root.query("UPDATE workspaces SET mode='saas' WHERE id=$1", [
    f.owner.workspaceId,
  ]);
  const response = await app.inject({
    method: "POST",
    url: `${f.prefix}/ownership/accept`,
    headers: f.targetHeaders,
    payload: { token: `osc_owner_${"A".repeat(43)}`, password },
  });
  expect(response.statusCode).toBe(403);
  expect(response.json().error.code).toBe("TOTP_REQUIRED");
  expect(
    (
      await db.root.query("SELECT role FROM memberships WHERE id=$1", [
        f.target.membershipId,
      ])
    ).rows[0].role,
  ).toBe("agent");
});
test("unconfigured Telegram stays unavailable and an untrusted provider callback is denied", async () => {
  const f = await fixture();
  const response = await app.inject({
    url: `${f.prefix}/telegram`,
    headers: f.targetHeaders,
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ available: false, items: [] });
  const issue = await app.inject({
    method: "POST",
    url: `${f.prefix}/telegram/codes`,
    headers: f.targetHeaders,
    payload: { kind: "private" },
  });
  expect(issue.statusCode).toBe(503);
  expect(issue.json().error.code).toBe("TELEGRAM_UNAVAILABLE");
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/integrations/telegram/callback",
        payload: { update_id: 1 },
      })
    ).statusCode,
  ).toBe(404);
});

test("Telegram connection accepts only a trusted callback and private codes never authorize groups", async () => {
  const f = await fixture(),
    url = "/api/v1/integrations/telegram/callback";
  for (const supplied of [undefined, "x".repeat(40), "é".repeat(40)]) {
    const response = await configured.inject({
      method: "POST",
      url,
      headers: supplied ? { "x-telegram-bot-api-secret-token": supplied } : {},
      payload: { update_id: 1 },
    });
    expect(response.statusCode).toBe(403);
  }
  expect(
    (
      await configured.inject({
        method: "POST",
        url: `${f.prefix}/telegram/codes`,
        headers: f.targetHeaders,
        payload: { kind: "group" },
      })
    ).statusCode,
  ).toBe(403);
  const issued = await configured.inject({
    method: "POST",
    url: `${f.prefix}/telegram/codes`,
    headers: f.targetHeaders,
    payload: { kind: "private" },
  });
  expect(issued.statusCode).toBe(201);
  expect(issued.headers["cache-control"]).toBe("no-store");
  const data = issued.json();
  expect(data.link).toBe(`https://t.me/FixtureBot?start=${data.code}`);
  const headers = { "x-telegram-bot-api-secret-token": "S".repeat(40) };
  const payload = {
    update_id: 2,
    message: {
      text: `/start ${data.code}`,
      chat: { id: 123456789, type: "private" },
    },
  };
  expect(
    (
      await configured.inject({
        method: "POST",
        url,
        headers,
        payload: {
          ...payload,
          message: {
            ...payload.message,
            chat: { id: -123456789, type: "group" },
          },
        },
      })
    ).statusCode,
  ).toBe(409);
  const response = await configured.inject({
    method: "POST",
    url,
    headers,
    payload,
  });
  expect(response.statusCode).toBe(200);
  expect(
    (await configured.inject({ method: "POST", url, headers, payload }))
      .statusCode,
  ).toBe(409);
  const connections = (
    await configured.inject({
      url: `${f.prefix}/telegram`,
      headers: f.targetHeaders,
    })
  ).json();
  expect(connections.items).toHaveLength(1);
  expect(connections.items[0]).toMatchObject({
    kind: "private",
    chat_type: "private",
  });
  expect(JSON.stringify(connections)).not.toContain("123456789");
  expect(JSON.stringify(connections)).not.toContain(data.code);
  expect(
    (
      await configured.inject({
        method: "DELETE",
        url: `${f.prefix}/telegram/${connections.items[0].id}`,
        headers: f.headers,
      })
    ).statusCode,
  ).toBe(404);
  expect(
    (
      await configured.inject({
        method: "DELETE",
        url: `${f.prefix}/telegram/${connections.items[0].id}`,
        headers: f.targetHeaders,
      })
    ).statusCode,
  ).toBe(200);
});

function totp(uri: string) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567",
    secret = new URL(uri).searchParams.get("secret")!;
  const bits = [...secret.replace(/=+$/, "").toUpperCase()]
    .map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(
    Array.from({ length: Math.floor(bits.length / 8) }, (_, i) =>
      Number.parseInt(bits.slice(i * 8, i * 8 + 8), 2),
    ),
  );
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const digest = createHmac("sha1", key).update(counter).digest(),
    offset = digest.at(-1)! & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(
    6,
    "0",
  );
}
test("real enrollment proof allows SaaS target promotion and stale unproved sessions stay denied", async () => {
  const f = await fixture();
  await db.root.query("UPDATE workspaces SET mode='saas' WHERE id=$1", [
    f.owner.workspaceId,
  ]);
  const issued = await new OwnershipService(db.pool, db.config).request(
    f.owner,
    { target_membership_id: f.target.membershipId },
  );
  const enabled = await app.inject({
    method: "POST",
    url: "/api/auth/two-factor/enable",
    headers: f.targetHeaders,
    payload: { password },
  });
  expect(enabled.statusCode).toBe(200);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${f.prefix}/ownership/accept`,
        headers: f.targetHeaders,
        payload: { token: issued.token, password },
      })
    ).statusCode,
  ).toBe(403);
  const verified = await app.inject({
    method: "POST",
    url: "/api/auth/two-factor/verify-totp",
    headers: f.targetHeaders,
    payload: { code: totp(enabled.json().totpURI), trustDevice: false },
  });
  expect(verified.statusCode).toBe(200);
  const headers = new Headers(f.targetHeaders);
  applySetCookies(headers, verified.headers["set-cookie"] as string[]);
  const current = {
    origin: f.targetHeaders.origin,
    cookie: headers.get("cookie")!,
  };
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${f.prefix}/ownership/accept`,
        headers: current,
        payload: { token: issued.token, password },
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await db.root.query("SELECT role FROM memberships WHERE id=$1", [
        f.target.membershipId,
      ])
    ).rows[0].role,
  ).toBe("owner");
  expect(
    (
      await app.inject({
        url: `${f.prefix}/conversations`,
        headers: f.targetHeaders,
      })
    ).statusCode,
  ).not.toBe(200);
});
