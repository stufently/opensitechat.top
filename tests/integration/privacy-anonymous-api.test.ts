import { afterAll, beforeAll, expect, test } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { applySetCookies } from "better-auth/cookies";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import {
  DomainError,
  type Member,
} from "../../packages/contracts/src/common.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { createAuth, registerAuth } from "../../apps/api/src/plugins/auth.js";
import { registerAI } from "../../apps/api/src/routes/ai.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { KnowledgeService } from "../../packages/domain/src/knowledge/service.js";
import { UsageBudgetService } from "../../packages/domain/src/ai/budget.js";
import { AIService } from "../../packages/domain/src/ai/service.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";
import {
  enrollLocalTombstoneStore,
  LocalTombstoneStore,
} from "../../packages/adapters/src/privacy/tombstones.js";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
import {
  AIProviderError,
  type AIProvider,
} from "../../packages/domain/src/ports/ai-provider.js";
import type { PriceSnapshot } from "../../packages/domain/src/ai/pricing.js";

const db = attachmentDatabase();
const budget = new UsageBudgetService();
const password = "Strong-fixture-password!42";
const services: PrivacyService[] = [];
const ais: AIService[] = [];
let root: string;
let app: FastifyInstance;
let storage: LocalStorage;
let store: LocalTombstoneStore;
const price: PriceSnapshot = {
  provider: "synthetic",
  model: "bounded",
  version: "v1",
  currency: "USD",
  input_micros_per_million: "1000000",
  output_micros_per_million: "1000000",
  reasoning_micros_per_million: "1000000",
  max_input_tokens: 10,
  max_output_tokens: 10,
  max_reasoning_tokens: 10,
  max_attempts: 1,
  usage_lookup: false,
};
const estimate = {
  price,
  input_tokens: 10,
  output_tokens: 0,
  reasoning_tokens: 0,
  attempts: 1,
};
const actual = {
  input_tokens: 2,
  output_tokens: 1,
  reasoning_tokens: 0,
  attempts: 1,
};

beforeAll(async () => {
  await db.start();
  root = await mkdtemp("/var/tmp/privacy-anonymous-api-");
  const directory = `${root}/journal`;
  const backupDirectory = `${root}/mirror`;
  const originId = randomUUID();
  await mkdir(directory, { mode: 0o700 });
  await mkdir(backupDirectory, { mode: 0o700 });
  await enrollLocalTombstoneStore({
    directory,
    backupDirectory,
    originId,
    retainedFrom: "2020-01-01T00:00:00.000Z",
  });
  store = new LocalTombstoneStore({ directory, backupDirectory, originId });
  storage = new LocalStorage(`${root}/files`);
  const auth = createAuth(db.auth, db.config);
  app = Fastify({
    logger: false,
    bodyLimit: 65536,
    ajv: { customOptions: { removeAdditional: false } },
  });
  app.setErrorHandler((error, request, reply) => {
    const e = error as Error & { validation?: unknown };
    const status =
      error instanceof DomainError ? error.status : e.validation ? 400 : 500;
    reply.code(status).send({
      error: {
        code:
          error instanceof DomainError
            ? error.code
            : e.validation
              ? "VALIDATION_ERROR"
              : "INTERNAL_ERROR",
        message: status === 500 ? "Internal error" : e.message,
        request_id: request.id,
      },
    });
  });
  app.addHook("onRequest", async (req) => {
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      req.url.startsWith("/api/v1/workspaces/") &&
      req.headers.origin !== new URL(db.config.publicUrl).origin
    )
      throw new DomainError(403, "INVALID_ORIGIN");
  });
  await registerAuth(app, db.config, db.auth, auth);
  await registerAI(
    app,
    auth,
    db.auth,
    db.pool,
    new AIService(db.pool, new Map()),
    db.config.masterKey,
  );
}, 120_000);

afterAll(async () => {
  await app?.close();
  await Promise.all(services.map((service) => service.stop()));
  await Promise.all(ais.map((service) => service.stop()));
  await db.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

function privacy() {
  const service = new PrivacyService(db.pool, storage, store, {
    queue: { async deleteEvent() {} },
    hashingKey: db.config.hashingKey,
  });
  services.push(service);
  return service;
}

async function untilDone(
  service: PrivacyService,
  userId: string,
  jobId: string,
) {
  for (let i = 0; i < 20; i++) {
    await service.tick(db.jobs);
    if ((await service.jobForAccount({ userId }, jobId)).state === "completed")
      return;
  }
  throw new Error("privacy job did not complete");
}

async function scene(
  providerName: string,
  provider: AIProvider,
  callLimit: number,
) {
  const owner = await db.member();
  const origin = `https://${randomUUID()}.test`;
  const site = await new WorkspacesService(db.pool).createSite(owner.actor, {
    name: "Privacy",
    origin,
  });
  const visitors = new VisitorService(db.pool, db.auth, db.config);
  const session = await visitors.createSession(site.public_key, origin);
  const visitor = await visitors.authenticate(session.token);
  const chat = new ConversationsService(db.pool);
  const conversation = (
    await chat.createConversation(
      visitor,
      {
        first_message: {
          client_message_id: randomUUID(),
          body: "Question",
          attachment_ids: [],
        },
      },
      randomUUID(),
    )
  ).conversation;
  await new KnowledgeService(db.pool).save(owner.actor, site.id, {
    title: "Support",
    body: "Support hours are 09:00–17:00 UTC.",
    published: true,
  });
  const ai = new AIService(db.pool, new Map([[providerName, provider]]));
  ais.push(ai);
  await ai.configure(owner.actor, site.id, {
    provider: providerName,
    enabled: true,
    call_limit: callLimit,
  });
  const visitorId = (
    await db.root.query("SELECT visitor_id FROM conversations WHERE id=$1", [
      conversation.id,
    ])
  ).rows[0].visitor_id as string;
  const messageId = (
    await db.root.query("SELECT id FROM messages WHERE conversation_id=$1", [
      conversation.id,
    ])
  ).rows[0].id as string;
  return { owner, site, origin, conversation, ai, visitorId, messageId };
}

async function calls(workspaceId: string) {
  const row = (
    await db.root.query(
      "SELECT COALESCE(sum(used_calls),0)::int AS used_calls, COALESCE(sum(pending_calls),0)::int AS pending_calls FROM privacy_call_totals WHERE workspace_id=$1",
      [workspaceId],
    )
  ).rows[0];
  return {
    used_calls: row.used_calls as number,
    pending_calls: row.pending_calls as number,
  };
}

async function login(actor: Member) {
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [actor.userId])
  ).rows[0].email as string;
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin: db.config.publicUrl },
    payload: { email, password },
  });
  expect(response.statusCode).toBe(200);
  const headers = new Headers();
  applySetCookies(headers, response.headers["set-cookie"] as string[]);
  return headers.get("cookie")!;
}

function cookieHeaders(cookie: string, requestOrigin = db.config.publicUrl) {
  return { cookie, origin: requestOrigin };
}

async function purgeVisitor(actor: Member, visitorId: string) {
  const service = privacy();
  await untilDone(
    service,
    actor.userId,
    (await service.requestDeletion(actor, { kind: "visitor", id: visitorId }))
      .id,
  );
}

test("owner resolves anonymous holds idempotently and purge does not restore accounting rows", async () => {
  let generated = 0;
  const provider: AIProvider = {
    metadata: () => ({
      accounting: "unpriced_cli_calls",
      embeddings: false,
      usageLookup: false,
    }),
    async generate() {
      generated += 1;
      throw new AIProviderError("TIMEOUT");
    },
  };
  const s = await scene("codex", provider, 5);
  const runIds: string[] = [];
  for (let i = 0; i < 2; i++) {
    const run = await s.ai.request(
      s.owner.actor,
      s.conversation.id,
      randomUUID(),
    );
    runIds.push(run.id);
    await s.ai.execute(s.owner.actor.workspaceId, run.id);
  }
  expect(generated).toBe(2);
  await purgeVisitor(s.owner.actor, s.visitorId);
  const cookie = await login(s.owner.actor);
  const admin = (await db.member("admin", s.owner.actor.workspaceId)).actor;
  const adminCookie = await login(admin);
  const usageUrl = `/api/v1/workspaces/${s.owner.actor.workspaceId}/ai/usage`;
  const usage = await app.inject({
    method: "GET",
    url: usageUrl,
    headers: cookieHeaders(cookie),
  });
  expect(usage.statusCode).toBe(200);
  const body = usage.json() as {
    anonymous_unresolved: {
      id: string;
      funding: string | null;
      state: string;
      amount_micros: string;
      call_pending: boolean;
    }[];
  };
  expect(body.anonymous_unresolved).toHaveLength(2);
  const serialized = JSON.stringify(body.anonymous_unresolved);
  for (const id of [
    s.visitorId,
    s.messageId,
    s.site.id,
    s.conversation.id,
    ...runIds,
  ])
    expect(serialized).not.toContain(id);
  for (const row of body.anonymous_unresolved) {
    expect(Object.keys(row).sort()).toEqual([
      "amount_micros",
      "call_pending",
      "funding",
      "id",
      "state",
    ]);
    expect(row.amount_micros).toBe("0");
    expect(row.state).toBe("unknown");
    expect(row.call_pending).toBe(true);
  }
  const adminUsage = await app.inject({
    method: "GET",
    url: usageUrl,
    headers: cookieHeaders(adminCookie),
  });
  expect(adminUsage.statusCode).toBe(200);
  expect(adminUsage.json().anonymous_unresolved).toEqual([]);
  const [first, second] = body.anonymous_unresolved;
  const resolve = (
    id: string,
    payload: unknown,
    headers = cookieHeaders(cookie),
  ) =>
    app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${s.owner.actor.workspaceId}/ai/anonymous-records/${id}/resolve`,
      headers: { ...headers, "content-type": "application/json" },
      payload: JSON.stringify(payload),
    });
  const used = await resolve(first!.id, { kind: "used", acknowledge: true });
  expect(used.statusCode).toBe(200);
  expect(used.json()).toEqual({ resolved: true });
  expect(await calls(s.owner.actor.workspaceId)).toEqual({
    used_calls: 2,
    pending_calls: 1,
  });
  const again = await resolve(first!.id, { kind: "used", acknowledge: true });
  expect(again.statusCode).toBe(200);
  expect(await calls(s.owner.actor.workspaceId)).toEqual({
    used_calls: 2,
    pending_calls: 1,
  });
  const released = await resolve(second!.id, {
    kind: "release",
    proof: "PROVIDER_CONFIRMED_ZERO",
  });
  expect(released.statusCode).toBe(200);
  expect(await calls(s.owner.actor.workspaceId)).toEqual({
    used_calls: 1,
    pending_calls: 0,
  });
  const releasedAgain = await resolve(second!.id, {
    kind: "release",
    proof: "PROVIDER_CONFIRMED_ZERO",
  });
  expect(releasedAgain.statusCode).toBe(200);
  expect(await calls(s.owner.actor.workspaceId)).toEqual({
    used_calls: 1,
    pending_calls: 0,
  });
  for (const id of runIds) {
    expect(
      (await db.root.query("SELECT 1 FROM ai_runs WHERE id=$1", [id])).rowCount,
    ).toBe(0);
    expect(
      (
        await db.root.query("SELECT 1 FROM ai_call_ledger WHERE run_id=$1", [
          id,
        ])
      ).rowCount,
    ).toBe(0);
  }
  expect(
    (await db.root.query("SELECT 1 FROM visitors WHERE id=$1", [s.visitorId]))
      .rowCount,
  ).toBe(0);
  expect(
    (
      await db.root.query("SELECT 1 FROM messages WHERE conversation_id=$1", [
        s.conversation.id,
      ])
    ).rowCount,
  ).toBe(0);
});

test("foreign and admin callers cannot settle a purged priced hold, and the body is strict", async () => {
  const s = await scene(
    "synthetic",
    {
      metadata: () => ({
        accounting: "priced",
        bounded: true,
        price,
        funding: "byok",
        embeddings: false,
        usageLookup: false,
      }),
      async generate() {
        throw new Error("no provider replay");
      },
    },
    50,
  );
  await withTenant(db.pool, s.owner.actor.workspaceId, (tx) =>
    budget.configureLocalPolicy(tx, s.owner.actor, null, {
      funding: "byok",
      daily_limit_micros: "100",
      monthly_limit_micros: "100",
      expected_version: 0,
    }),
  );
  const runId = (
    await db.root.query(
      "INSERT INTO ai_runs(workspace_id,site_id,conversation_id,request_key,requested_by,provider,trigger_seq,handling_version,knowledge_version,state) VALUES($1,$2,$3,$4,$5,'synthetic',1,1,1,'succeeded') RETURNING id",
      [
        s.owner.actor.workspaceId,
        s.site.id,
        s.conversation.id,
        randomUUID(),
        s.owner.actor.membershipId,
      ],
    )
  ).rows[0].id as string;
  await withTenant(db.pool, s.owner.actor.workspaceId, async (tx) => {
    const selection = await budget.discoverAccounts(tx, {
      siteId: s.site.id,
      funding: "byok",
    });
    const ctx = await budget.lockUsageAccounts(tx, selection.account_ids);
    await budget.reserveUsage(ctx, runId, estimate, {
      siteId: s.site.id,
      funding: "byok",
      policy_version: selection.policy_version,
    });
    await budget.markUsageUnknown(ctx, runId, "TIMEOUT");
  });
  await db.root.query(
    "INSERT INTO ai_call_ledger(workspace_id,site_id,run_id,state)VALUES($1,$2,$3,'unknown')",
    [s.owner.actor.workspaceId, s.site.id, runId],
  );
  await purgeVisitor(s.owner.actor, s.visitorId);
  const unresolved = (await s.ai.usage(s.owner.actor)).anonymous_unresolved;
  expect(unresolved).toHaveLength(1);
  const finId = unresolved[0]!.id;
  const ownerCookie = await login(s.owner.actor);
  const admin = (await db.member("admin", s.owner.actor.workspaceId)).actor;
  const adminCookie = await login(admin);
  const foreign = (await db.member()).actor;
  const foreignCookie = await login(foreign);
  const accounts = () =>
    db.root.query(
      "SELECT reserved_micros, spent_micros FROM budget_accounts WHERE workspace_id=$1 ORDER BY id",
      [s.owner.actor.workspaceId],
    );
  const before = (await accounts()).rows;
  expect(before.length).toBeGreaterThan(0);
  for (const row of before)
    expect(row).toEqual({ reserved_micros: "10", spent_micros: "0" });
  const post = (
    workspaceId: string,
    cookie: string,
    payload: unknown,
    origin = db.config.publicUrl,
  ) =>
    app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${workspaceId}/ai/anonymous-records/${finId}/resolve`,
      headers: {
        ...cookieHeaders(cookie, origin),
        "content-type": "application/json",
      },
      payload: JSON.stringify(payload),
    });
  const settle = { kind: "settle", actual };
  const missing = await post(foreign.workspaceId, foreignCookie, settle);
  expect(missing.statusCode).toBe(404);
  expect(missing.json().error.code).toBe("NOT_FOUND");
  const outsider = await post(s.owner.actor.workspaceId, foreignCookie, settle);
  expect(outsider.statusCode).toBe(404);
  expect(outsider.json().error.code).toBe("NOT_FOUND");
  const denied = await post(s.owner.actor.workspaceId, adminCookie, settle);
  expect(denied.statusCode).toBe(403);
  expect(denied.json().error.code).toBe("FORBIDDEN");
  const wrongOrigin = await post(
    s.owner.actor.workspaceId,
    ownerCookie,
    settle,
    "https://evil.example",
  );
  expect(wrongOrigin.statusCode).toBe(403);
  expect(wrongOrigin.json().error.code).toBe("INVALID_ORIGIN");
  for (const payload of [
    { kind: "used" },
    { kind: "used", acknowledge: false },
    { kind: "used", acknowledge: true, reason: "extra" },
    { kind: "release", proof: "CONFIRMED_ZERO" },
    { kind: "release", proof: "NOT_STARTED", note: "extra" },
    { kind: "settle", actual: { input_tokens: 1 } },
    { kind: "settle", actual, extra: true },
    {},
  ]) {
    const invalid = await post(s.owner.actor.workspaceId, ownerCookie, payload);
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe("VALIDATION_ERROR");
  }
  expect((await accounts()).rows).toEqual(before);
  expect(
    (await db.root.query("SELECT 1 FROM ai_runs WHERE id=$1", [runId]))
      .rowCount,
  ).toBe(0);
  const settled = await post(s.owner.actor.workspaceId, ownerCookie, {
    kind: "settle",
    actual: { ...actual, external_usage_id: "provider/request_1" },
  });
  expect(settled.statusCode).toBe(200);
  expect(settled.json()).toEqual({ resolved: true });
  const repeat = await post(s.owner.actor.workspaceId, ownerCookie, settle);
  expect(repeat.statusCode).toBe(200);
  const conflict = await post(s.owner.actor.workspaceId, ownerCookie, {
    kind: "settle",
    actual: { ...actual, external_usage_id: "different" },
  });
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json().error.code).toBe("USAGE_RESERVATION_CONFLICT");
  for (const row of (await accounts()).rows)
    expect(row).toEqual({ reserved_micros: "0", spent_micros: "3" });
  expect(
    (
      await db.root.query(
        "SELECT state, settled_micros::text, external_usage_id FROM privacy_financial_records WHERE id=$1",
        [finId],
      )
    ).rows[0],
  ).toMatchObject({
    state: "settled",
    settled_micros: "3",
    external_usage_id: "provider/request_1",
  });
  expect(
    (await db.root.query("SELECT 1 FROM ai_runs WHERE id=$1", [runId]))
      .rowCount,
  ).toBe(0);
  expect(
    (await db.root.query("SELECT 1 FROM visitors WHERE id=$1", [s.visitorId]))
      .rowCount,
  ).toBe(0);
  expect(
    (
      await db.root.query("SELECT 1 FROM messages WHERE conversation_id=$1", [
        s.conversation.id,
      ])
    ).rowCount,
  ).toBe(0);
});

test("platform anonymous holds stay forbidden on the local route", async () => {
  const { actor } = await db.member();
  const fin = (
    await db.root.query(
      "INSERT INTO privacy_financial_records(workspace_id,state,amount_micros,settled_micros,funding,currency,provider,price,call_pending)VALUES($1,'unknown',10,0,'platform','USD','synthetic',$2,false)RETURNING id",
      [
        actor.workspaceId,
        {
          input_micros_per_million: 1000000,
          output_micros_per_million: 1000000,
          reasoning_micros_per_million: 1000000,
          max_input_tokens: 10,
          max_output_tokens: 10,
          max_reasoning_tokens: 10,
          max_attempts: 1,
        },
      ],
    )
  ).rows[0].id as string;
  const response = await app.inject({
    method: "POST",
    url: `/api/v1/workspaces/${actor.workspaceId}/ai/anonymous-records/${fin}/resolve`,
    headers: cookieHeaders(await login(actor)),
    payload: {
      kind: "release",
      proof: "PROVIDER_CONFIRMED_ZERO",
    },
  });
  expect(response.statusCode).toBe(403);
  expect(response.json().error.code).toBe("PLATFORM_FINANCE_REQUIRED");
  expect(
    (
      await db.root.query(
        "SELECT state FROM privacy_financial_records WHERE id=$1",
        [fin],
      )
    ).rows[0].state,
  ).toBe("unknown");
});
