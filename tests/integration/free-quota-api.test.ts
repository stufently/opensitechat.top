import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import { applySetCookies } from "better-auth/cookies";
import { buildApp } from "../../apps/api/src/app.js";
import type { Member } from "../../packages/contracts/src/common.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";

const db = attachmentDatabase();
const password = "Strong-fixture-password!42";
const resources = [
  "sites",
  "staff",
  "monthlyDialogs",
  "retentionDays",
  "storageBytes",
  "knowledgeSources",
  "knowledgeChunks",
] as const;
let app: FastifyInstance;
let storagePath: string;

beforeAll(async () => {
  storagePath = await mkdtemp("/var/tmp/osc-free-quota-api-");
  await db.start();
  app = await buildApp({ ...db.config, storagePath }, new Map());
}, 120_000);

afterAll(async () => {
  await app?.close();
  await db.stop();
  if (storagePath?.startsWith("/var/tmp/osc-free-quota-api-")) {
    await rm(storagePath, { recursive: true, force: true });
  }
}, 60_000);

async function login(actor: Member) {
  const email = (
    await db.root.query<{ email: string }>(
      'SELECT email FROM "user" WHERE id=$1',
      [actor.userId],
    )
  ).rows[0]!.email;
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

async function signIn(email: string) {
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

function accounts() {
  return db.auth.query<{ n: number }>("SELECT count(*)::int AS n FROM account");
}

function membershipsFor(workspaceId: string, email: string) {
  return db.root.query<{ n: number; role: string | null }>(
    `SELECT count(*)::int AS n, min(m.role) AS role
       FROM memberships m
       JOIN "user" u ON u.id = m.user_id
      WHERE m.workspace_id = $1 AND lower(u.email) = lower($2)`,
    [workspaceId, email],
  );
}

test("owner invite and reissue stay on one row, and usage follows the fresh role", async () => {
  const owner = (await db.member("owner")).actor;
  const agent = (await db.member("agent", owner.workspaceId)).actor;
  const ownerHeaders = await login(owner);
  const agentHeaders = await login(agent);
  const prefix = `/api/v1/workspaces/${owner.workspaceId}`;
  const email = `agent-${randomUUID()}@example.test`;

  expect((await app.inject({ url: `${prefix}/usage` })).statusCode).toBe(401);
  expect(
    (
      await app.inject({
        url: `${prefix}/usage`,
        headers: agentHeaders,
      })
    ).statusCode,
  ).toBe(403);

  const usage = await app.inject({
    url: `${prefix}/usage`,
    headers: ownerHeaders,
  });
  expect(usage.statusCode).toBe(200);
  for (const name of resources) {
    expect(usage.json().limits[name]).toBeNull();
    expect(usage.json().used[name]).toEqual(expect.any(String));
    expect(usage.json().state[name]).toBe("unlimited");
  }

  const created = await app.inject({
    method: "POST",
    url: `${prefix}/invitations`,
    headers: ownerHeaders,
    payload: { email, role: "agent" },
  });
  expect(created.statusCode).toBe(201);
  expect(created.headers["cache-control"]).toBe("no-store");
  const invitationId = created.json().id as string;
  const token = created.json().token as string;
  expect(invitationId).toEqual(expect.any(String));
  expect(token).toEqual(expect.any(String));

  const listed = await app.inject({
    url: `${prefix}/invitations`,
    headers: ownerHeaders,
  });
  expect(listed.statusCode).toBe(200);
  expect(JSON.stringify(listed.json())).not.toContain(token);
  expect(JSON.stringify(listed.json())).not.toMatch(/hash/i);
  expect(listed.json().items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: invitationId, email, role: "agent" }),
    ]),
  );

  const reissued = await app.inject({
    method: "POST",
    url: `${prefix}/invitations/${invitationId}/reissue`,
    headers: ownerHeaders,
  });
  expect(reissued.statusCode).toBe(200);
  expect(reissued.headers["cache-control"]).toBe("no-store");
  expect(reissued.json().id).toBe(invitationId);
  expect(reissued.json().token).not.toBe(token);

  const stale = await app.inject({
    method: "POST",
    url: "/api/v1/account/invitations/accept",
    headers: ownerHeaders,
    payload: { token },
  });
  expect(stale.statusCode).toBe(409);
  expect((await membershipsFor(owner.workspaceId, email)).rows[0]!.n).toBe(0);

  await db.root.query("UPDATE memberships SET role='admin' WHERE id=$1", [
    owner.membershipId,
  ]);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${prefix}/invitations/${invitationId}/reissue`,
        headers: ownerHeaders,
      })
    ).statusCode,
  ).toBe(403);
}, 120_000);

test("invite registration creates the account only, and accept is the membership", async () => {
  const owner = (await db.member("owner")).actor;
  const headers = await login(owner);
  const prefix = `/api/v1/workspaces/${owner.workspaceId}`;
  const email = `invitee-${randomUUID()}@example.test`;
  const before = (await accounts()).rows[0]!.n;
  const created = await app.inject({
    method: "POST",
    url: `${prefix}/invitations`,
    headers,
    payload: { email, role: "agent" },
  });
  expect(created.statusCode).toBe(201);
  const token = created.json().token as string;

  const registered = await app.inject({
    method: "POST",
    url: "/api/v1/account/invitations/register",
    headers: { origin: db.config.publicUrl },
    payload: { token, email, password, name: "Invitee" },
  });
  expect(registered.statusCode).toBe(201);
  expect((await accounts()).rows[0]!.n).toBe(before + 1);
  expect((await membershipsFor(owner.workspaceId, email)).rows[0]!.n).toBe(0);

  const session = await signIn(email);
  const denied = await app.inject({
    method: "POST",
    url: "/api/v1/account/invitations/accept",
    headers: { cookie: session.cookie },
    payload: { token },
  });
  expect(denied.statusCode).toBe(403);
  expect((await membershipsFor(owner.workspaceId, email)).rows[0]!.n).toBe(0);

  const accepted = await app.inject({
    method: "POST",
    url: "/api/v1/account/invitations/accept",
    headers: session,
    payload: { token },
  });
  expect(accepted.statusCode).toBe(200);
  expect(
    (await membershipsFor(owner.workspaceId, email)).rows[0],
  ).toMatchObject({
    n: 1,
    role: "agent",
  });
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/account/invitations/accept",
        headers: session,
        payload: { token },
      })
    ).statusCode,
  ).toBe(409);
}, 120_000);

test("a missing or wrong invitation token does not create a user", async () => {
  const owner = (await db.member("owner")).actor;
  const before = (await accounts()).rows[0]!.n;
  const email = `missing-${randomUUID()}@example.test`;
  for (const token of ["", "not-a-token"]) {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/account/invitations/register",
      headers: { origin: db.config.publicUrl },
      payload: { token, email, password, name: "Missing" },
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(response.statusCode).toBeLessThan(500);
  }
  expect((await accounts()).rows[0]!.n).toBe(before);
  expect((await membershipsFor(owner.workspaceId, email)).rows[0]!.n).toBe(0);
}, 120_000);
