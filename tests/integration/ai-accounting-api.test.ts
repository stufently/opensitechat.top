import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { beforeAll, afterAll, test, expect } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Member } from "../../packages/contracts/src/common.js";
import { buildApp } from "../../apps/api/src/app.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { UsageBudgetService } from "../../packages/domain/src/ai/budget.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import type { PriceSnapshot } from "../../packages/domain/src/ai/pricing.js";
const db = attachmentDatabase(),
  budget = new UsageBudgetService();
let app: FastifyInstance, files: string;
beforeAll(async () => {
  await db.start();
  files = await mkdtemp("/var/tmp/osc-ai-api-");
  app = await buildApp(
    { ...db.config, storagePath: files },
    new Map([
      [
        "codex",
        {
          async generate() {
            throw new Error(
              "Synthetic provider should not execute for accounting administration",
            );
          },
        },
      ],
    ]),
  );
}, 30000);
afterAll(async () => {
  await app?.close();
  await db.stop();
  if (files) await rm(files, { recursive: true, force: true });
});
async function cookie(actor: Member) {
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
  return login.cookies.map((c) => `${c.name}=${c.value}`).join(";");
}
const base = (actor: Member) => `/api/v1/workspaces/${actor.workspaceId}/ai`;
function safe(value: unknown, secret: string) {
  const text = JSON.stringify(value);
  expect(text).not.toContain(secret);
  for (const field of [
    "ciphertext",
    "wrapped_key",
    "master_key",
    "authFile",
    "auth_file",
    "profilePath",
    "profile_path",
  ])
    expect(text).not.toContain(field);
}
test("HTTP credential CRUD returns safe metadata; effective roles, tenant isolation and versions apply", async () => {
  const owner = await db.member(),
    admin = await db.member("admin", owner.actor.workspaceId),
    agent = await db.member("agent", owner.actor.workspaceId),
    foreign = await db.member();
  const headers = {
      origin: db.config.publicUrl,
      cookie: await cookie(admin.actor),
    },
    secret = "synthetic-http-secret-1234",
    url = `${base(owner.actor)}/credentials`;
  const created = await app.inject({
    method: "POST",
    url,
    headers,
    payload: { provider: "synthetic", type: "api_key", secret },
  });
  expect(created.statusCode).toBe(201);
  const row = created.json();
  expect(row).toMatchObject({
    provider: "synthetic",
    type: "api_key",
    configured: true,
    last_four: "1234",
    version: 1,
  });
  safe(row, secret);
  expect(Object.keys(row).sort()).toEqual(
    [
      "id",
      "provider",
      "type",
      "configured",
      "last_four",
      "version",
      "rotated_at",
    ].sort(),
  );
  const listed = await app.inject({ url, headers });
  expect(listed.statusCode).toBe(200);
  expect(listed.json().items).toHaveLength(1);
  safe(listed.json(), secret);
  const agentHeaders = {
    origin: db.config.publicUrl,
    cookie: await cookie(agent.actor),
  };
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers: agentHeaders,
        payload: { provider: "synthetic", type: "api_key", secret },
      })
    ).statusCode,
  ).toBe(403);
  expect((await app.inject({ url, headers: agentHeaders })).statusCode).toBe(
    403,
  );
  const ownForeignUrl = `${base(foreign.actor)}/credentials/${row.id}`,
    foreignHeaders = {
      origin: db.config.publicUrl,
      cookie: await cookie(foreign.actor),
    };
  expect(
    (
      await app.inject({
        method: "PUT",
        url: ownForeignUrl,
        headers: foreignHeaders,
        payload: {
          provider: "synthetic",
          type: "api_key",
          secret,
          expected_version: 1,
        },
      })
    ).statusCode,
  ).toBe(404);
  expect((await app.inject({ url, headers: foreignHeaders })).statusCode).toBe(
    404,
  );
  const updated = await app.inject({
    method: "PUT",
    url: `${url}/${row.id}`,
    headers,
    payload: {
      provider: "synthetic",
      type: "api_key",
      secret: "synthetic-http-new-secret-5678",
      expected_version: 1,
    },
  });
  expect(updated.statusCode).toBe(200);
  expect(updated.json()).toMatchObject({ version: 2, last_four: "5678" });
  safe(updated.json(), "synthetic-http-new-secret-5678");
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: `${url}/${row.id}`,
        headers,
        payload: { expected_version: 1 },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: `${url}/${row.id}`,
        headers,
        payload: {
          provider: "synthetic",
          type: "api_key",
          secret,
          expected_version: 1,
        },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: ownForeignUrl,
        headers: foreignHeaders,
        payload: { expected_version: 2 },
      })
    ).statusCode,
  ).toBe(404);
  await db.root.query("UPDATE memberships SET role='agent'WHERE id=$1", [
    admin.actor.membershipId,
  ]);
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: `${url}/${row.id}`,
        headers,
        payload: { expected_version: 2 },
      })
    ).statusCode,
  ).toBe(403);
  const deleted = await app.inject({
    method: "DELETE",
    url: `${url}/${row.id}`,
    headers: { origin: db.config.publicUrl, cookie: await cookie(owner.actor) },
    payload: { expected_version: 2 },
  });
  expect(deleted.statusCode).toBe(200);
  expect(
    (
      await app.inject({
        url,
        headers: {
          origin: db.config.publicUrl,
          cookie: await cookie(owner.actor),
        },
      })
    ).json().items,
  ).toHaveLength(0);
});
test("HTTP local budget has optimistic versions and cannot mint platform credit", async () => {
  const owner = await db.member(),
    admin = await db.member("admin", owner.actor.workspaceId),
    agent = await db.member("agent", owner.actor.workspaceId),
    site = await new WorkspacesService(db.pool).createSite(owner.actor, {
      name: "HTTP budget",
      origin: "https://http-budget.test",
    });
  const url = `${base(owner.actor)}/budget`,
    headers = {
      origin: db.config.publicUrl,
      cookie: await cookie(admin.actor),
    },
    body = {
      site_id: null,
      funding: "byok",
      daily_limit_micros: "100",
      monthly_limit_micros: "1000",
      expected_version: 0,
    };
  const created = await app.inject({
    method: "PUT",
    url,
    headers,
    payload: body,
  });
  expect(created.statusCode).toBe(200);
  expect(created.json()).toMatchObject({
    daily_limit_micros: "100",
    version: 1,
  });
  expect(
    (await app.inject({ method: "PUT", url, headers, payload: body }))
      .statusCode,
  ).toBe(409);
  expect(
    (
      await app.inject({
        method: "PUT",
        url,
        headers,
        payload: { ...body, funding: "platform" },
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await app.inject({
        method: "PUT",
        url,
        headers,
        payload: { ...body, expected_version: 1, limit_micros: "999999" },
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await app.inject({
        method: "PUT",
        url,
        headers: {
          origin: db.config.publicUrl,
          cookie: await cookie(agent.actor),
        },
        payload: { ...body, expected_version: 1 },
      })
    ).statusCode,
  ).toBe(403);
  const updated = await app.inject({
    method: "PUT",
    url,
    headers,
    payload: {
      ...body,
      daily_limit_micros: "50",
      monthly_limit_micros: "500",
      expected_version: 1,
    },
  });
  expect(updated.statusCode).toBe(200);
  expect(updated.json()).toMatchObject({
    version: 2,
    daily_limit_micros: "50",
    monthly_limit_micros: "500",
  });
  const summary = await app.inject({
    url: `${url}?site_id=${site.id}&funding=byok`,
    headers,
  });
  expect(summary.statusCode).toBe(200);
  expect(summary.json().accounts).toHaveLength(2);
  expect(
    summary
      .json()
      .accounts.every(
        (a: { reserved_micros: string; spent_micros: string }) =>
          a.reserved_micros === "0" && a.spent_micros === "0",
      ),
  ).toBe(true);
});
async function unknown(actor: Member, mode: "byok" | "platform" = "byok") {
  const origin = `https://${randomUUID()}.test`;
  const site = await new WorkspacesService(db.pool).createSite(actor, {
      name: "Unknown",
      origin,
    }),
    vs = new VisitorService(db.pool, db.auth, db.config),
    session = await vs.createSession(site.public_key, origin),
    visitor = await vs.authenticate(session.token),
    conversation = (
      await new ConversationsService(db.pool).createConversation(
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
  if (mode === "byok")
    await withTenant(db.pool, actor.workspaceId, (tx) =>
      budget.configureLocalPolicy(tx, actor, null, {
        funding: "byok",
        daily_limit_micros: "100",
        monthly_limit_micros: "1000",
        expected_version: 0,
      }),
    );
  else {
    await db.root.query(
      "INSERT INTO ai_budget_policies(workspace_id,funding,daily_limit_micros,monthly_limit_micros)VALUES($1,'platform',100,1000)",
      [actor.workspaceId],
    );
    await db.root.query(
      "INSERT INTO budget_accounts(workspace_id,funding,scope,limit_micros)VALUES($1,'platform','trial',100)",
      [actor.workspaceId],
    );
  }
  const run = (
    await db.root.query(
      "INSERT INTO ai_runs(workspace_id,site_id,conversation_id,request_key,requested_by,provider,trigger_seq,handling_version,knowledge_version,state)VALUES($1,$2,$3,$4,$5,'synthetic',1,1,1,'unknown')RETURNING id",
      [
        actor.workspaceId,
        site.id,
        conversation.id,
        randomUUID(),
        actor.membershipId,
      ],
    )
  ).rows[0].id;
  const price: PriceSnapshot = {
    provider: "synthetic",
    model: "bounded",
    version: "api-fixture",
    currency: "USD",
    input_micros_per_million: "1000000",
    output_micros_per_million: "0",
    reasoning_micros_per_million: "0",
    max_input_tokens: 10,
    max_output_tokens: 0,
    max_reasoning_tokens: 0,
    max_attempts: 1,
    usage_lookup: false,
  };
  await withTenant(db.pool, actor.workspaceId, async (tx) => {
    const s = await budget.discoverAccounts(tx, {
        siteId: site.id,
        funding: mode,
      }),
      ctx = await budget.lockUsageAccounts(tx, s.account_ids);
    await budget.reserveUsage(
      ctx,
      run,
      {
        price,
        input_tokens: 10,
        output_tokens: 0,
        reasoning_tokens: 0,
        attempts: 1,
      },
      { siteId: site.id, funding: mode, policy_version: s.policy_version },
    );
    await budget.markUsageUnknown(ctx, run, "TIMEOUT");
  });
  return run as string;
}
test("HTTP unknown resolution requires acknowledged current Owner and rejects platform holds", async () => {
  const owner = await db.member(),
    admin = await db.member("admin", owner.actor.workspaceId),
    id = await unknown(owner.actor),
    url = `${base(owner.actor)}/runs/${id}/resolve`,
    headers = {
      origin: db.config.publicUrl,
      cookie: await cookie(owner.actor),
    },
    body = {
      actual: null,
      proof: "ACKNOWLEDGED_DUPLICATE_COST_RISK",
      reason: "Operator accepts duplicate-cost risk after investigation",
      acknowledge_duplicate_cost_risk: true,
    };
  const projection = await app.inject({
    url: `${base(owner.actor)}/runs/${id}`,
    headers,
  });
  expect(projection.statusCode).toBe(200);
  expect(projection.json()).toMatchObject({
    id,
    state: "unknown",
    usage_state: "unknown",
  });
  for (const field of [
    "lease_token",
    "effect_lease",
    "snapshot",
    "account_ids",
    "ciphertext",
    "secret",
  ])
    expect(projection.json()).not.toHaveProperty(field);
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers,
        payload: { ...body, acknowledge_duplicate_cost_risk: false },
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers: {
          origin: db.config.publicUrl,
          cookie: await cookie(admin.actor),
        },
        payload: body,
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        url,
        headers,
        payload: { ...body, proof: "PROVIDER_USAGE" },
      })
    ).statusCode,
  ).toBe(422);
  const result = await app.inject({
    method: "POST",
    url,
    headers,
    payload: body,
  });
  expect(result.statusCode).toBe(200);
  expect(
    (
      await db.root.query(
        "SELECT state,release_proof FROM ai_usage_reservations WHERE run_id=$1",
        [id],
      )
    ).rows[0],
  ).toMatchObject({ state: "released", release_proof: body.proof });
  expect(
    (await app.inject({ method: "POST", url, headers, payload: body }))
      .statusCode,
  ).toBe(200);
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int n FROM audit_events WHERE resource_id=$1 AND action LIKE 'ai.usage.resolved.%'",
        [id],
      )
    ).rows[0].n,
  ).toBe(1);
  const platformOwner = await db.member(),
    platformId = await unknown(platformOwner.actor, "platform");
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${base(platformOwner.actor)}/runs/${platformId}/resolve`,
        headers: {
          origin: db.config.publicUrl,
          cookie: await cookie(platformOwner.actor),
        },
        payload: body,
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await db.root.query(
        "SELECT state FROM ai_usage_reservations WHERE run_id=$1",
        [platformId],
      )
    ).rows[0].state,
  ).toBe("unknown");
  const nextOwner = await db.member(),
    nextId = await unknown(nextOwner.actor),
    nextHeaders = {
      origin: db.config.publicUrl,
      cookie: await cookie(nextOwner.actor),
    };
  await db.root.query("UPDATE memberships SET role='admin'WHERE id=$1", [
    nextOwner.actor.membershipId,
  ]);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${base(nextOwner.actor)}/runs/${nextId}/resolve`,
        headers: nextHeaders,
        payload: body,
      })
    ).statusCode,
  ).toBe(403);
});
