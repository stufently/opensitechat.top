import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Member } from "../../packages/contracts/src/common.js";
import { buildApp } from "../../apps/api/src/app.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";

const db = attachmentDatabase();
let app: FastifyInstance, directory: string;
beforeAll(async () => {
  await db.start();
  directory = await mkdtemp("/var/tmp/osc-knowledge-api-");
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
test("HTTP knowledge gaps expose only bounded topic counts to a current Admin", async () => {
  const owner = await db.member();
  const agent = await db.member("agent", owner.actor.workspaceId);
  const site = await new WorkspacesService(db.pool).createSite(owner.actor, {
    name: "Gap API",
  });
  const url = `/api/v1/workspaces/${owner.actor.workspaceId}/sites/${site.id}/knowledge/gaps`;
  const own = await headers(owner.actor),
    limited = await headers(agent.actor);
  expect(
    (await app.inject({ method: "GET", url, headers: limited })).statusCode,
  ).toBe(403);
  const response = await app.inject({ method: "GET", url, headers: own });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({
    window_days: 30,
    topics: [],
    truncated: false,
  });
  await db.root.query("UPDATE memberships SET role='agent' WHERE id=$1", [
    owner.actor.membershipId,
  ]);
  expect(
    (await app.inject({ method: "GET", url, headers: own })).statusCode,
  ).toBe(403);
});
test("HTTP accepts exact 100 KiB ASCII candidates and rejects oversized UTF8 before creating sources", async () => {
  const owner = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(owner.actor, {
    name: "Byte boundary API",
  });
  const h = await headers(owner.actor);
  const url = `/api/v1/workspaces/${owner.actor.workspaceId}/sites/${site.id}/knowledge/versions`;
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers: h,
        payload: { title: "Exact bound", body: "a".repeat(102400) },
      })
    ).statusCode,
  ).toBe(201);
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers: h,
        payload: { title: "Over bound", body: "я".repeat(51201) },
      })
    ).statusCode,
  ).toBe(422);
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int AS n FROM knowledge_sources WHERE site_id=$1",
        [site.id],
      )
    ).rows[0].n,
  ).toBe(1);
});
test("HTTP stages a draft separately, publishes optimistically, preserves active content and immediately unpublishes", async () => {
  const owner = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(owner.actor, {
    name: "Version API",
  });
  const h = await headers(owner.actor);
  const base = `/api/v1/workspaces/${owner.actor.workspaceId}/sites/${site.id}/knowledge`;
  const staged = await app.inject({
    method: "POST",
    url: `${base}/versions`,
    headers: h,
    payload: {
      title: "Hours",
      body: "Support hours are 09:00–18:00 UTC.",
      locale: "en",
    },
  });
  expect(staged.statusCode).toBe(201);
  const first = staged.json();
  expect(first.source.published).toBe(false);
  const published = await app.inject({
    method: "POST",
    url: `${base}/${first.source.id}/publish`,
    headers: h,
    payload: {
      version_id: first.version.id,
      expected_version: first.source.version,
    },
  });
  expect(published.statusCode).toBe(200);
  const current = published.json();
  const next = await app.inject({
    method: "POST",
    url: `${base}/versions`,
    headers: h,
    payload: {
      source_id: current.id,
      expected_version: current.version,
      title: "Changed hours",
      body: "Unreviewed draft hours.",
      locale: "en",
    },
  });
  expect(next.statusCode).toBe(201);
  const candidate = next.json();
  expect(candidate.source.current_version_id).toBe(first.version.id);
  expect(candidate.source.body).toBe("Support hours are 09:00–18:00 UTC.");
  const history = await app.inject({
    method: "GET",
    url: `${base}/${current.id}/versions`,
    headers: h,
  });
  expect(history.statusCode).toBe(200);
  expect(history.json().items).toHaveLength(2);
  const stale = await app.inject({
    method: "POST",
    url: `${base}/${current.id}/publish`,
    headers: h,
    payload: {
      version_id: candidate.version.id,
      expected_version: current.version,
    },
  });
  expect(stale.statusCode).toBe(409);
  const unpublish = await app.inject({
    method: "POST",
    url: `${base}/${current.id}/unpublish`,
    headers: h,
    payload: { expected_version: candidate.source.version },
  });
  expect(unpublish.statusCode).toBe(200);
  expect(unpublish.json().published).toBe(false);
});
test("knowledge version reads and writes require effective Admin membership and correct workspace/site", async () => {
  const owner = await db.member(),
    agent = await db.member("agent", owner.actor.workspaceId),
    foreign = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(owner.actor, {
    name: "Scoped API",
  });
  const base = `/api/v1/workspaces/${owner.actor.workspaceId}/sites/${site.id}/knowledge`;
  const own = await headers(owner.actor),
    staff = await headers(agent.actor),
    other = await headers(foreign.actor);
  const stage = await app.inject({
    method: "POST",
    url: `${base}/versions`,
    headers: own,
    payload: { title: "Private draft", body: "Must stay workspace scoped." },
  });
  expect(stage.statusCode).toBe(201);
  const id = stage.json().source.id;
  for (const path of [base, `${base}/${id}`, `${base}/${id}/versions`]) {
    expect(
      (await app.inject({ method: "GET", url: path, headers: staff }))
        .statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: path, headers: other }))
        .statusCode,
    ).toBe(404);
  }
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${base}/versions`,
        headers: staff,
        payload: { title: "Denied", body: "Denied" },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: `${base}/${id}`,
        headers: own,
        payload: { expected_version: stage.json().source.version },
      })
    ).json(),
  ).toEqual({ deleted: true });
  expect(
    (await app.inject({ method: "GET", url: `${base}/${id}`, headers: own }))
      .statusCode,
  ).toBe(404);
});
test("HTTP imports enqueue only verified HTTPS pages; durable status hides execution leases", async () => {
  const owner = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(owner.actor, {
    name: "Import API",
    origin: "https://docs.example.test",
  });
  const h = await headers(owner.actor),
    base = `/api/v1/workspaces/${owner.actor.workspaceId}/sites/${site.id}/knowledge/imports`;
  const payload = {
    url: "https://docs.example.test/faq?utm_source=fixture",
    title: "Imported FAQ",
    request_key: randomUUID(),
  };
  const unverified = await app.inject({
    method: "POST",
    url: base,
    headers: h,
    payload,
  });
  expect(unverified.statusCode).toBe(422);
  await db.root.query(
    "UPDATE site_origins SET verified_at=now() WHERE site_id=$1",
    [site.id],
  );
  const queued = await app.inject({
    method: "POST",
    url: base,
    headers: h,
    payload,
  });
  expect(queued.statusCode).toBe(202);
  const job = queued.json();
  const read = await app.inject({
    method: "GET",
    url: `${base}/${job.id}`,
    headers: h,
  });
  expect(read.statusCode).toBe(200);
  expect(read.json().state).toBe("queued");
  expect(JSON.stringify(read.json())).not.toContain("lease");
  expect(
    (
      await app.inject({
        method: "POST",
        url: base,
        headers: h,
        payload: {
          ...payload,
          request_key: randomUUID(),
          url: "https://user:secret@docs.example.test/faq",
        },
      })
    ).statusCode,
  ).toBe(422);
});

test("archived cleanup requires current Admin, cookie reauthentication and canonical Origin", async () => {
  const owner = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(owner.actor, {
    name: "Cleanup API",
  });
  const h = await headers(owner.actor);
  const base = `/api/v1/workspaces/${owner.actor.workspaceId}/sites/${site.id}/knowledge`;
  const staged = await app.inject({
    method: "POST",
    url: `${base}/versions`,
    headers: h,
    payload: { title: "Retained", body: "Archived content" },
  });
  expect(staged.statusCode).toBe(201);
  const source = staged.json().source;
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: `${base}/${source.id}`,
        headers: h,
        payload: { expected_version: source.version },
      })
    ).statusCode,
  ).toBe(200);
  const archived = await app.inject({
    method: "GET",
    url: `${base}/archived`,
    headers: h,
  });
  expect(archived.statusCode).toBe(200);
  expect(archived.headers["cache-control"]).toBe("no-store");
  expect(archived.json().items).toEqual([
    expect.objectContaining({ id: source.id, version: source.version + 1 }),
  ]);
  expect(archived.json().items[0]).not.toHaveProperty("body");
  const url = `${base}/${source.id}/purge`;
  const payload = {
    expected_version: source.version + 1,
    password: "Strong-fixture-password!42",
  };
  for (const [requestHeaders, body, status] of [
    [{ ...h, authorization: "Bearer forbidden" }, payload, 401],
    [{ cookie: h.cookie }, payload, 403],
    [{ ...h, origin: "https://foreign.example" }, payload, 403],
    [h, { ...payload, password: "Incorrect" }, 401],
    [h, { ...payload, expected_version: source.version }, 409],
  ] as const) {
    const response = await app.inject({
      method: "POST",
      url,
      headers: requestHeaders,
      payload: body,
    });
    expect(response.statusCode).toBe(status);
    expect(response.headers["cache-control"]).toBe("no-store");
  }
  const deleted = await app.inject({
    method: "POST",
    url,
    headers: h,
    payload,
  });
  expect(deleted.statusCode).toBe(200);
  expect(deleted.json()).toEqual({ deleted: true });
  expect(
    (
      await app.inject({ method: "GET", url: `${base}/archived`, headers: h })
    ).json().items,
  ).toEqual([]);
  await db.root.query("UPDATE memberships SET role='agent' WHERE id=$1", [
    owner.actor.membershipId,
  ]);
  expect(
    (await app.inject({ method: "GET", url: `${base}/archived`, headers: h }))
      .statusCode,
  ).toBe(403);
  expect(
    (await app.inject({ method: "POST", url, headers: h, payload })).statusCode,
  ).toBe(403);
});
