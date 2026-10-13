import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../apps/api/src/app.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { AIService } from "../../packages/domain/src/ai/service.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import type {
  AIProvider,
  GenerateInput,
} from "../../packages/domain/src/ports/ai-provider.js";

const db = attachmentDatabase(),
  inputs: GenerateInput[] = [];
const providers = new Map<string, AIProvider>([
  [
    "codex",
    {
      async generate(input) {
        inputs.push(input);
        return {
          answer: `Private ${input.purpose}`,
          citation_ids: [],
          handoff: false,
        };
      },
    },
  ],
]);
let app: FastifyInstance, directory: string;
beforeAll(async () => {
  await db.start();
  directory = await mkdtemp("/var/tmp/osc-ai-purpose-http-");
  app = await buildApp({ ...db.config, storagePath: directory }, providers);
});
afterAll(async () => {
  await app?.close();
  await db.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function fixture() {
  const owner = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(owner.actor, {
    name: "HTTP purposes",
    origin: "https://purposes.example.test",
  });
  const visitors = new VisitorService(db.pool, db.auth, db.config);
  const session = await visitors.createSession(
    site.public_key,
    "https://purposes.example.test",
  );
  const visitor = await visitors.authenticate(session.token);
  const chat = new ConversationsService(db.pool);
  const initial = await chat.createConversation(
    visitor,
    {
      first_message: {
        client_message_id: randomUUID(),
        body: "Public support question",
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  const note = await chat.sendMessage(owner.actor, initial.conversation.id, {
    client_message_id: randomUUID(),
    body: "PRIVATE_HTTP_CANARY",
    visibility: "private",
    attachment_ids: [],
    expected_version: initial.conversation.version,
  });
  const ai = new AIService(db.pool, providers);
  await ai.configure(owner.actor, site.id, {
    provider: "codex",
    enabled: true,
    call_limit: 20,
  });
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [
      owner.actor.userId,
    ])
  ).rows[0].email;
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin: db.config.publicUrl },
    payload: { email, password: "Strong-fixture-password!42" },
  });
  expect(login.statusCode).toBe(200);
  const headers = {
    origin: db.config.publicUrl,
    cookie: login.cookies.map((x) => `${x.name}=${x.value}`).join(";"),
  };
  const base = `/api/v1/workspaces/${owner.actor.workspaceId}`;
  return { owner, initial, note, ai, headers, base, visitor, chat, session };
}
test.each(["rephrase", "translate", "summary"] as const)(
  "HTTP %s forwards validated public selection and leaves output private",
  async (purpose) => {
    const f = await fixture();
    const selection =
      purpose === "summary"
        ? {}
        : {
            message_id: f.initial.message.id,
            ...(purpose === "translate" ? { target_locale: "ru" } : {}),
          };
    const response = await app.inject({
      method: "POST",
      url: `${f.base}/conversations/${f.initial.conversation.id}/copilot`,
      headers: f.headers,
      payload: { request_key: randomUUID(), purpose, ...selection },
    });
    expect(response.statusCode).toBe(202);
    const id = response.json().id;
    await f.ai.execute(f.owner.actor.workspaceId, id);
    let result = await app.inject({
      method: "GET",
      url: `${f.base}/ai/runs/${id}`,
      headers: f.headers,
    });
    expect(result.statusCode).toBe(200);
    // The application's background worker may already own this execution.
    // A 202 response promises asynchronous completion, not an immediate result.
    await expect
      .poll(
        async () => {
          result = await app.inject({
            method: "GET",
            url: `${f.base}/ai/runs/${id}`,
            headers: f.headers,
          });
          expect(result.statusCode).toBe(200);
          return result.json().state;
        },
        { timeout: 5_000, interval: 20 },
      )
      .toBe("succeeded");
    expect(result.json()).toMatchObject({
      state: "succeeded",
      purpose,
      answer: `Private ${purpose}`,
    });
    expect(JSON.stringify(inputs.at(-1))).not.toContain("PRIVATE_HTTP_CANARY");
    expect(result.json()).not.toHaveProperty("selected_text");
    expect(
      JSON.stringify(
        await f.chat.getEvents(f.visitor, f.initial.conversation.id, "0"),
      ),
    ).not.toContain(`Private ${purpose}`);
  },
);
test("HTTP rejects private selections and raw prompt injection fields without reserving calls", async () => {
  const f = await fixture();
  const url = `${f.base}/conversations/${f.initial.conversation.id}/copilot`;
  const privateSelection = await app.inject({
    method: "POST",
    url,
    headers: f.headers,
    payload: {
      request_key: randomUUID(),
      purpose: "rephrase",
      message_id: f.note.message.id,
    },
  });
  expect(privateSelection.statusCode).toBe(404);
  const forged = await app.inject({
    method: "POST",
    url,
    headers: f.headers,
    payload: {
      request_key: randomUUID(),
      purpose: "summary",
      selected_text: "PRIVATE_HTTP_CANARY",
    },
  });
  expect(forged.statusCode).toBe(400);
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int AS n FROM ai_call_ledger WHERE workspace_id=$1",
        [f.owner.actor.workspaceId],
      )
    ).rows[0].n,
  ).toBe(0);
});
test("HTTP human send preserves AI attribution after edits and includes it in idempotency", async () => {
  const f = await fixture();
  const proposal = await f.ai.request(
    f.owner.actor,
    f.initial.conversation.id,
    randomUUID(),
    { purpose: "rephrase", message_id: f.initial.message.id },
  );
  await f.ai.execute(f.owner.actor.workspaceId, proposal.id);
  const payload = {
    client_message_id: randomUUID(),
    body: "A human edited this suggestion.",
    visibility: "public",
    attachment_ids: [],
    expected_version: f.note.conversation.version,
    ai_run_id: proposal.id,
  };
  const url = `${f.base}/conversations/${f.initial.conversation.id}/messages`;
  const sent = await app.inject({
    method: "POST",
    url,
    headers: f.headers,
    payload,
  });
  expect(sent.statusCode).toBe(201);
  expect(sent.json().message).toMatchObject({
    ai_run_id: proposal.id,
    sender_kind: "agent",
    body: payload.body,
  });
  const replay = await app.inject({
    method: "POST",
    url,
    headers: f.headers,
    payload,
  });
  expect(replay.statusCode).toBe(201);
  expect(replay.json().message.id).toBe(sent.json().message.id);
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers: f.headers,
        payload: { ...payload, ai_source_changed_ack: true },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers: f.headers,
        payload: {
          ...payload,
          client_message_id: randomUUID(),
          visibility: "private",
          expected_version: sent.json().conversation.version,
        },
      })
    ).statusCode,
  ).toBe(403);
});
test("visitor handoff is scoped to the session and repeated requests preserve the current queue", async () => {
  const f = await fixture();
  const other = await fixture();
  const url = `/api/v1/widget/conversations/${f.initial.conversation.id}/handoff`;
  const headers = {
    origin: new URL(db.config.widgetUrl).origin,
    authorization: `Bearer ${f.session.token}`,
  };
  const denied = await app.inject({
    method: "POST",
    url: `/api/v1/widget/conversations/${other.initial.conversation.id}/handoff`,
    headers,
    payload: {},
  });
  expect(denied.statusCode).toBe(404);
  await db.root.query(
    "UPDATE conversations SET handling_mode='ai_active' WHERE id=$1",
    [f.initial.conversation.id],
  );
  const first = await app.inject({ method: "POST", url, headers, payload: {} });
  expect(first.statusCode).toBe(200);
  expect(first.json().handling_mode).toBe("human_queue");
  const repeated = await app.inject({
    method: "POST",
    url,
    headers,
    payload: {},
  });
  expect(repeated.statusCode).toBe(200);
  expect(repeated.json().version).toBe(first.json().version);
  expect(repeated.json()).not.toHaveProperty("handling_version");
});
