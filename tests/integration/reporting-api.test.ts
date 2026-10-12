import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Member } from "../../packages/contracts/src/common.js";
import { buildApp } from "../../apps/api/src/app.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
const db = attachmentDatabase();
let app: FastifyInstance, directory: string;
beforeAll(async () => {
  await db.start();
  directory = await mkdtemp("/var/tmp/osc-report-api-");
  app = await buildApp({ ...db.config, storagePath: directory }, new Map());
});
afterAll(async () => {
  await app?.close();
  await db.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function headers(actor: Member) {
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [actor.userId])
  ).rows[0].email;
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin: db.config.publicUrl },
    payload: { email, password: "Strong-fixture-password!42" },
  });
  expect(login.statusCode).toBe(200);
  return {
    origin: db.config.publicUrl,
    cookie: login.cookies.map((x) => `${x.name}=${x.value}`).join(";"),
  };
}
const period = new URLSearchParams({
  from: new Date(Date.now() - 86400000).toISOString(),
  to: new Date(Date.now() + 86400000).toISOString(),
}).toString();
test("report HTTP/CSV requires fresh Admin, validates range and emits aggregate no-sample truth", async () => {
  const owner = (await db.member()).actor,
    agent = (await db.member("agent", owner.workspaceId)).actor,
    foreign = (await db.member()).actor;
  const own = await headers(owner),
    staff = await headers(agent),
    other = await headers(foreign),
    url = `/api/v1/workspaces/${owner.workspaceId}/reports`;
  const response = await app.inject({ url: `${url}?${period}`, headers: own });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    new_conversations: 0,
    first_reply: {
      sample_size: 0,
      median_business_seconds: null,
      p90_business_seconds: null,
    },
    csat: { sample_size: 0, good_rate: null },
    sla: { eligible: 0, breach_rate: null },
  });
  const csv = await app.inject({ url: `${url}.csv?${period}`, headers: own });
  expect(csv.statusCode).toBe(200);
  expect(csv.headers["content-type"]).toContain("text/csv");
  expect(csv.body).toContain('"first_reply.median_business_seconds",""');
  expect(csv.body).toContain('"first_reply.sample_size","0"');
  expect(
    (await app.inject({ url: `${url}?${period}`, headers: staff })).statusCode,
  ).toBe(403);
  expect(
    (await app.inject({ url: `${url}?${period}`, headers: other })).statusCode,
  ).toBe(404);
  expect(
    (
      await app.inject({
        url: `${url}?from=2026-01-01T00:00:00Z&to=2026-12-01T00:00:00Z`,
        headers: own,
      })
    ).statusCode,
  ).toBe(422);
  expect(
    (
      await app.inject({
        url: `${url}?${period}&private_body=true`,
        headers: own,
      })
    ).statusCode,
  ).toBe(400);
  await db.root.query("UPDATE memberships SET role='agent' WHERE id=$1", [
    owner.membershipId,
  ]);
  expect(
    (await app.inject({ url: `${url}.csv?${period}`, headers: own }))
      .statusCode,
  ).toBe(403);
});
test("site engagement is optimistic, Admin scoped and bounded before public configuration", async () => {
  const owner = (await db.member()).actor,
    agent = (await db.member("agent", owner.workspaceId)).actor,
    foreign = (await db.member()).actor;
  const site = await new WorkspacesService(db.pool).createSite(owner, {
      name: "Engagement",
      origin: db.config.publicUrl,
    }),
    own = await headers(owner),
    url = `/api/v1/workspaces/${owner.workspaceId}/sites/${site.id}/engagement`;
  expect((await app.inject({ url, headers: own })).json()).toEqual({
    version: 0,
    settings: { starters: [], invitation: null },
  });
  const settings = {
    starters: [{ label: "Shipping", text: "What is the shipping price?" }],
    invitation: {
      enabled: true,
      path_prefix: "/pricing",
      delay_seconds: 15,
      text: "Need help?",
    },
  };
  expect(
    (
      await app.inject({
        method: "PUT",
        url,
        headers: own,
        payload: { expected_version: 0, settings },
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        method: "PUT",
        url,
        headers: own,
        payload: { expected_version: 0, settings },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await app.inject({
        method: "PUT",
        url,
        headers: own,
        payload: {
          expected_version: 1,
          settings: {
            ...settings,
            invitation: {
              ...settings.invitation,
              path_prefix: "/pricing?secret=1",
            },
          },
        },
      })
    ).statusCode,
  ).toBe(422);
  expect(
    (await app.inject({ url, headers: await headers(agent) })).statusCode,
  ).toBe(403);
  expect(
    (await app.inject({ url, headers: await headers(foreign) })).statusCode,
  ).toBe(404);
  const vs = new VisitorService(db.pool, db.auth, db.config),
    session = await vs.createSession(site.public_key, db.config.publicUrl);
  const config = await app.inject({
    url: "/api/v1/widget/config",
    headers: { authorization: `Bearer ${session.token}` },
  });
  expect(config.statusCode).toBe(200);
  expect(config.json().engagement).toEqual(settings);
});
test("CSAT HTTP ties ratings to visitor and exact closure, with idempotent retry and new rating on reclose", async () => {
  const owner = (await db.member()).actor,
    site = await new WorkspacesService(db.pool).createSite(owner, {
      name: "Ratings",
      origin: db.config.publicUrl,
    }),
    vs = new VisitorService(db.pool, db.auth, db.config),
    session = await vs.createSession(site.public_key, db.config.publicUrl),
    visitor = await vs.authenticate(session.token),
    other = await vs.createSession(site.public_key, db.config.publicUrl),
    chat = new ConversationsService(db.pool);
  const first = await chat.createConversation(
      visitor,
      {
        first_message: {
          body: "ReportPIICanary",
          client_message_id: randomUUID(),
          attachment_ids: [],
        },
      },
      randomUUID(),
    ),
    url = `/api/v1/widget/conversations/${first.conversation.id}/csat`,
    h = {
      origin: db.config.widgetUrl,
      authorization: `Bearer ${session.token}`,
    };
  expect((await app.inject({ url, headers: h })).json()).toMatchObject({
    status: "open",
    rating: null,
    can_confirm_ai_resolution: false,
  });
  const closed = await chat.status(
    owner,
    first.conversation.id,
    "resolved",
    first.conversation.version,
  );
  const payload = { resolution_no: closed.resolution_no, rating: "good" };
  for (let i = 0; i < 2; i++)
    expect(
      (await app.inject({ method: "POST", url, headers: h, payload }))
        .statusCode,
    ).toBe(200);
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers: h,
        payload: { ...payload, rating: "bad" },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await app.inject({
        url,
        headers: { authorization: `Bearer ${other.token}` },
      })
    ).statusCode,
  ).toBe(404);
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers: { authorization: `Bearer ${session.token}` },
        payload,
      })
    ).statusCode,
  ).toBe(403);
  const opened = await chat.status(owner, closed.id, "open", closed.version),
    reclosed = await chat.status(owner, opened.id, "resolved", opened.version);
  expect(
    (await app.inject({ method: "POST", url, headers: h, payload })).statusCode,
  ).toBe(409);
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers: h,
        payload: { resolution_no: reclosed.resolution_no, rating: "bad" },
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/api/v1/widget/conversations/${closed.id}/ai/confirmed`,
        headers: h,
        payload: { expected_version: reclosed.version },
      })
    ).statusCode,
  ).toBe(409);
  const report = await app.inject({
    url: `/api/v1/workspaces/${owner.workspaceId}/reports?${period}`,
    headers: await headers(owner),
  });
  expect(report.statusCode).toBe(200);
  expect(report.body).not.toContain("ReportPIICanary");
  expect(report.json().csat).toMatchObject({
    good: 1,
    bad: 1,
    sample_size: 2,
    good_rate: 0.5,
  });
});
