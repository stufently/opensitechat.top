import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { beforeAll, afterAll, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../apps/api/src/app.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { AIService } from "../../packages/domain/src/ai/service.js";
import type { AIProvider } from "../../packages/domain/src/ports/ai-provider.js";
import type { Member } from "../../packages/contracts/src/common.js";

const db = attachmentDatabase();
const providers = new Map<string, AIProvider>([
  [
    "codex",
    {
      identity: () => ({
        provider: "codex",
        model: "http-fixture-v1",
        prompt: "test-v1",
        retrieval: "fts-v1",
        chunking: "bytes-v1",
      }),
      async generate() {
        return {
          answer: "Please ask a person.",
          citation_ids: [],
          handoff: true,
        };
      },
    },
  ],
]);
let app: FastifyInstance, directory: string;
beforeAll(async () => {
  await db.start();
  directory = await mkdtemp("/var/tmp/osc-activation-http-");
  app = await buildApp({ ...db.config, storagePath: directory }, providers);
});
afterAll(async () => {
  await app?.close();
  await db.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function login(actor: Member) {
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [actor.userId])
  ).rows[0].email;
  const result = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin: db.config.publicUrl },
    payload: { email, password: "Strong-fixture-password!42" },
  });
  expect(result.statusCode).toBe(200);
  return {
    origin: db.config.publicUrl,
    cookie: result.cookies.map((x) => `${x.name}=${x.value}`).join(";"),
  };
}
test("activation HTTP is Admin-only and validates hashes and explicit acknowledgement", async () => {
  const owner = await db.member();
  const agent = await db.member("agent", owner.actor.workspaceId);
  const foreign = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(owner.actor, {
    name: "Activation API",
  });
  await new AIService(db.pool, providers).configure(owner.actor, site.id, {
    enabled: true,
    provider: "codex",
    call_limit: 100,
  });
  const ownerHeaders = await login(owner.actor),
    agentHeaders = await login(agent.actor),
    foreignHeaders = await login(foreign.actor);
  const base = `/api/v1/workspaces/${owner.actor.workspaceId}/sites/${site.id}/ai`;
  const input = {
    questions: Array.from(
      { length: 20 },
      (_, i) => `Unknown support question ${i}`,
    ),
    request_key: randomUUID(),
  };
  const denied = await app.inject({
    method: "POST",
    url: `${base}/activations`,
    headers: agentHeaders,
    payload: input,
  });
  expect(denied.statusCode).toBe(403);
  const response = await app.inject({
    method: "POST",
    url: `${base}/activations`,
    headers: ownerHeaders,
    payload: input,
  });
  expect(response.statusCode).toBe(202);
  const suite = response.json();
  const read = await app.inject({
    method: "GET",
    url: `${base}/activations/${suite.id}`,
    headers: ownerHeaders,
  });
  expect(read.statusCode).toBe(200);
  expect(read.json().cases).toHaveLength(20);
  const caseId = read.json().cases[0].id;
  expect(
    (
      await app.inject({
        method: "GET",
        url: `${base}/activations/${suite.id}`,
        headers: agentHeaders,
      })
    ).statusCode,
  ).toBe(403);
  expect([403, 404]).toContain(
    (
      await app.inject({
        method: "GET",
        url: `${base}/activations/${suite.id}`,
        headers: foreignHeaders,
      })
    ).statusCode,
  );
  const review = `${base}/activations/${suite.id}/cases/${caseId}/review`;
  expect(
    (
      await app.inject({
        method: "POST",
        url: review,
        headers: ownerHeaders,
        payload: { label: "grounded", answer_sha256: "forged" },
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${base}/activations/${suite.id}/approve`,
        headers: ownerHeaders,
        payload: { acknowledge: false, snapshot_sha256: "a".repeat(64) },
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: `${base}/autopilot`,
        headers: ownerHeaders,
        payload: { enabled: true, expected_version: 1 },
      })
    ).statusCode,
  ).toBe(409);
});
test("activation HTTP rejects incomplete suites and raw provider configuration", async () => {
  const owner = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(owner.actor, {
    name: "Activation bounds",
  });
  const headers = await login(owner.actor);
  const url = `/api/v1/workspaces/${owner.actor.workspaceId}/sites/${site.id}/ai/activations`;
  for (const payload of [
    { questions: ["Only one question"], request_key: randomUUID() },
    {
      questions: Array(20).fill("A question"),
      request_key: randomUUID(),
      model: "forged-client-model",
    },
  ])
    expect(
      (await app.inject({ method: "POST", url, headers, payload })).statusCode,
    ).toBe(400);
});
