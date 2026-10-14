import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../apps/api/src/app.js";
import { attachmentDatabase } from "../portability/helpers/database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
const db = attachmentDatabase();
let apps: FastifyInstance[] = [],
  directory: string;
beforeAll(async () => {
  directory = await mkdtemp("/var/tmp/osc-abuse-runtime-");
  await db.start();
  for (let i = 0; i < 2; i++)
    apps.push(
      await buildApp({ ...db.config, storagePath: directory }, new Map()),
    );
}, 120_000);
afterAll(async () => {
  for (const app of apps) await app.close();
  await db.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 60_000);
async function fixture() {
  const { actor } = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(actor, {
    name: "Admission",
    origin: "https://runtime.example.test",
  });
  return { actor, site };
}
function session(site: { public_key: string }, index: number) {
  return apps[index % 2]!.inject({
    method: "POST",
    url: "/api/v1/widget/sessions",
    headers: {
      origin: "https://runtime.example.test",
      "x-forwarded-for": `8.8.8.${index + 1}`,
    },
    payload: { site_key: site.public_key },
  });
}
test("two API instances share session admission and ignore spoofed forwarded IPs", async () => {
  const { site } = await fixture();
  for (let i = 0; i < 30; i++)
    expect((await session(site, i)).statusCode).toBe(201);
  const denied = await session(site, 30);
  expect(denied.statusCode).toBe(429);
  expect((await session(site, 31)).statusCode).toBe(429);
  expect((await session(site, 32)).statusCode).toBe(429);
  expect(Number(denied.headers["retry-after"])).toBeGreaterThan(0);
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int n FROM visitor_sessions WHERE site_id=$1",
        [site.id],
      )
    ).rows[0].n,
  ).toBe(30);
  const values = (
    await db.root.query("SELECT ip_key FROM abuse_attempts WHERE site_id=$1", [
      site.id,
    ])
  ).rows.map((x) => x.ip_key);
  expect(new Set(values).size).toBe(1);
  expect(values[0]).toMatch(/^[0-9a-f]{64}$/);
});
test("successful command replay bypasses exhausted admission while conflicts and denied writes preserve business state", async () => {
  const { site } = await fixture();
  const s = await session(site, 0);
  expect(s.statusCode).toBe(201);
  const headers = {
    origin: new URL(db.config.widgetUrl).origin,
    authorization: `Bearer ${s.json().token}`,
  };
  const key = randomUUID(),
    first = {
      first_message: {
        client_message_id: randomUUID(),
        body: "Start",
        attachment_ids: [],
      },
    };
  const created = await apps[0]!.inject({
    method: "POST",
    url: "/api/v1/widget/conversations",
    headers: { ...headers, "idempotency-key": key },
    payload: first,
  });
  expect(created.statusCode).toBe(201);
  const id = created.json().conversation.id;
  const command = {
    client_message_id: randomUUID(),
    body: "Canonical",
    attachment_ids: [],
  };
  const send = (payload: typeof command, index = 0) =>
    apps[index]!.inject({
      method: "POST",
      url: `/api/v1/widget/conversations/${id}/messages`,
      headers,
      payload,
    });
  expect((await send(command)).statusCode).toBe(201);
  for (let i = 0; i < 4; i++)
    expect(
      (await send({ ...command, client_message_id: randomUUID() }, i % 2))
        .statusCode,
    ).toBe(201);
  const denied = await send({ ...command, client_message_id: randomUUID() }, 1);
  expect(denied.statusCode).toBe(429);
  expect((await send(command, 1)).statusCode).toBe(201);
  expect((await send({ ...command, body: "Changed" }, 1)).statusCode).toBe(409);
  expect(
    (
      await apps[1]!.inject({
        method: "POST",
        url: "/api/v1/widget/conversations",
        headers: { ...headers, "idempotency-key": key },
        payload: first,
      })
    ).statusCode,
  ).toBe(201);
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int n FROM messages WHERE conversation_id=$1",
        [id],
      )
    ).rows[0].n,
  ).toBe(6);
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int n FROM abuse_attempts WHERE site_id=$1 AND action='message'",
        [site.id],
      )
    ).rows[0].n,
  ).toBe(5);
});
