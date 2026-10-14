import { beforeAll, afterAll, test, expect } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
const db = attachmentDatabase();
beforeAll(() => db.start());
afterAll(() => db.stop());
test("integration persistence exists with tenant isolation before runtime consumers", async () => {
  const rows = (
    await db.root.query(
      "SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class WHERE relname IN('api_tokens','webhook_endpoints','webhook_events','webhook_deliveries','webhook_journal') ORDER BY relname",
    )
  ).rows;
  expect(rows).toHaveLength(5);
  expect(rows.every((r) => r.relrowsecurity && r.relforcerowsecurity)).toBe(
    true,
  );
});
import { randomUUID, createHmac, createHash } from "node:crypto";
import { APITokensService } from "../../packages/domain/src/integrations/tokens.js";
import { WebhooksService } from "../../packages/domain/src/integrations/webhooks.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import type {
  WebhookPort,
  WebhookResult,
} from "../../packages/domain/src/ports/webhooks.js";
import {
  WEBHOOK_EVENT_TYPES,
  WebhookEnvelopeSchema,
} from "../../packages/contracts/src/integrations.js";
const tokens = new APITokensService(db.pool, db.auth, {
  hashingKey: db.config.hashingKey,
});
const sent: {
  url: string;
  body: Buffer;
  headers: Readonly<Record<string, string>>;
  signal: AbortSignal;
}[] = [];
let outcome: WebhookResult = { status: "sent" };
const port: WebhookPort = {
  validate: async () => {},
  post: async (input) => {
    if (!(await input.preSend())) return { status: "suppressed" };
    sent.push(input);
    return outcome;
  },
};
const hooks = new WebhooksService(db.pool, port, {
  masterKey: db.config.masterKey,
  publicUrl: db.config.publicUrl,
});
afterAll(() => hooks.stop());
async function fixture() {
  const { actor } = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(actor, {
    name: "Integrations",
    origin: "http://localhost:4000",
  });
  const vs = new VisitorService(db.pool, db.auth, db.config);
  const session = await vs.createSession(
    site.public_key,
    "http://localhost:4000",
  );
  const visitor = await vs.authenticate(session.token);
  const chat = new ConversationsService(db.pool);
  return {
    actor,
    site,
    visitor,
    chat,
    create: () =>
      chat.createConversation(
        visitor,
        {
          first_message: {
            body: "Public café body",
            client_message_id: randomUUID(),
            attachment_ids: [],
          },
        },
        randomUUID(),
      ),
  };
}
async function tick() {
  await hooks.tick(db.jobs);
}
async function due(id: string) {
  await db.root.query(
    "UPDATE webhook_deliveries SET due_at=now()-interval'1 second' WHERE id=$1",
    [id],
  );
}
async function disableAll() {
  await db.root.query("UPDATE webhook_endpoints SET enabled=false");
  await db.root.query(
    "UPDATE webhook_deliveries SET state='suppressed',lease_until=NULL WHERE state IN('queued','running')",
  );
}
test("tokens are once-visible keyed hashes with exact scopes and DB-clock expiry", async () => {
  const { actor } = await db.member();
  const issued = await tokens.issue(actor, {
    name: "Automation",
    scopes: ["conversations:read"],
  });
  expect(issued.token).toMatch(/^osc_api_[A-Za-z0-9_-]{43}$/);
  const row = (
    await db.root.query("SELECT * FROM api_tokens WHERE id=$1", [issued.id])
  ).rows[0];
  expect(row.token_hash).toBe(
    createHmac("sha256", db.config.hashingKey)
      .update(issued.token)
      .digest("hex"),
  );
  expect(Date.parse(issued.expires_at) - row.created_at.getTime()).toBe(
    90 * 86400000,
  );
  const listed = await tokens.list(actor);
  expect(JSON.stringify(listed)).not.toContain(issued.token);
  expect(JSON.stringify(listed)).not.toContain(row.token_hash);
  expect(listed[0]).toMatchObject({
    id: issued.id,
    scopes: ["conversations:read"],
  });
  for (const input of [
    { name: "x", scopes: ["*"] },
    { name: "x", scopes: ["reports:read"], expires_in_days: 366 },
    { name: "x", scopes: ["contacts:read", "contacts:read"] },
    { name: "x", scopes: [], surprise: true },
  ])
    await expect(tokens.issue(actor, input as any)).rejects.toMatchObject({
      code: "INVALID_API_TOKEN",
    });
  await expect(db.auth.query("SELECT * FROM api_tokens")).rejects.toMatchObject(
    { code: "42501" },
  );
});
test("token lookup is workspace-bound with immediate scope, expiry, revoke, downgrade and membership cutoffs", async () => {
  const { actor } = await db.member(),
    other = (await db.member()).actor;
  const issuer = (await db.member("admin", actor.workspaceId)).actor;
  const t = await tokens.issue(issuer, {
    name: "Read",
    scopes: ["conversations:read", "reports:read"],
  });
  expect(
    await tokens.authenticate(t.token, actor.workspaceId, "conversations:read"),
  ).toMatchObject(issuer);
  await expect(
    tokens.authenticate(t.token, other.workspaceId, "conversations:read"),
  ).rejects.toMatchObject({ code: "INVALID_API_TOKEN" });
  await expect(
    tokens.authenticate(t.token, actor.workspaceId, "contacts:read"),
  ).rejects.toMatchObject({ code: "API_TOKEN_SCOPE_REQUIRED" });
  await db.root.query("UPDATE memberships SET role='agent' WHERE id=$1", [
    issuer.membershipId,
  ]);
  await expect(
    tokens.authenticate(t.token, actor.workspaceId, "conversations:read"),
  ).rejects.toMatchObject({ code: "INVALID_API_TOKEN" });
  await db.root.query("UPDATE memberships SET role='admin' WHERE id=$1", [
    issuer.membershipId,
  ]);
  await tokens.revoke(actor, t.id);
  await expect(
    tokens.authenticate(t.token, actor.workspaceId, "reports:read"),
  ).rejects.toMatchObject({ code: "INVALID_API_TOKEN" });
  const suspended = await tokens.issue(issuer, {
    name: "Suspended",
    scopes: ["contacts:write"],
  });
  await db.root.query("UPDATE memberships SET state='suspended' WHERE id=$1", [
    issuer.membershipId,
  ]);
  await expect(
    tokens.authenticate(suspended.token, actor.workspaceId, "contacts:write"),
  ).rejects.toMatchObject({ code: "INVALID_API_TOKEN" });
  const expired = await tokens.issue(actor, {
    name: "Expired",
    scopes: ["reports:read"],
  });
  await db.root.query(
    "UPDATE api_tokens SET created_at=now()-interval'2 days',expires_at=now()-interval'1 day' WHERE id=$1",
    [expired.id],
  );
  await expect(
    tokens.authenticate(expired.token, actor.workspaceId, "reports:read"),
  ).rejects.toMatchObject({ code: "INVALID_API_TOKEN" });
  await db.root.query(
    "UPDATE workspaces SET lifecycle='deleting' WHERE id=$1",
    [actor.workspaceId],
  );
  await expect(
    tokens.authenticate(expired.token, actor.workspaceId, "reports:read"),
  ).rejects.toMatchObject({ code: "INVALID_API_TOKEN" });
});
test("SaaS token issuance and use require exactly one enabled verified current issuer factor", async () => {
  const { actor } = await db.member();
  await db.root.query("UPDATE workspaces SET mode='saas' WHERE id=$1", [
    actor.workspaceId,
  ]);
  await expect(
    tokens.issue(actor, { name: "SaaS", scopes: ["reports:read"] }),
  ).rejects.toMatchObject({ code: "TOTP_REQUIRED" });
  await db.root.query('UPDATE "user" SET "twoFactorEnabled"=true WHERE id=$1', [
    actor.userId,
  ]);
  await db.root.query(
    'INSERT INTO "twoFactor"(id,secret,"backupCodes","userId",verified) VALUES($1,$2,$3,$4,true)',
    [randomUUID(), "fixture-secret", "fixture-codes", actor.userId],
  );
  const issued = await tokens.issue(actor, {
    name: "SaaS",
    scopes: ["reports:read"],
  });
  expect(
    await tokens.authenticate(issued.token, actor.workspaceId, "reports:read"),
  ).toMatchObject(actor);
  await db.root.query(
    'INSERT INTO "twoFactor"(id,secret,"backupCodes","userId",verified) VALUES($1,$2,$3,$4,true)',
    [randomUUID(), "fixture-secret", "fixture-codes", actor.userId],
  );
  await expect(
    tokens.authenticate(issued.token, actor.workspaceId, "reports:read"),
  ).rejects.toMatchObject({ code: "INVALID_API_TOKEN" });
  await expect(
    tokens.issue(actor, { name: "Duplicate", scopes: ["reports:read"] }),
  ).rejects.toMatchObject({ code: "TOTP_REQUIRED" });
});
test("canonical first message yields distinct durable created/message identities, metadata default, no notes", async () => {
  await disableAll();
  sent.length = 0;
  outcome = { status: "sent" };
  const f = await fixture();
  const ep = await hooks.create(f.actor, {
    url: "https://receiver.example.test/inbound?secret=query",
    event_types: [...WEBHOOK_EVENT_TYPES],
  });
  expect(ep.secret).toMatch(/^osc_wh_[A-Za-z0-9_-]{43}$/);
  expect(JSON.stringify(await hooks.list(f.actor))).not.toContain(ep.secret);
  const c = await f.create();
  expect(
    (
      await db.root.query("SELECT seq FROM messages WHERE id=$1", [
        c.message.id,
      ])
    ).rows[0].seq,
  ).toBe("1");
  await f.chat.sendMessage(f.actor, c.conversation.id, {
    body: "PRIVATE NOTE",
    visibility: "private",
    client_message_id: randomUUID(),
    attachment_ids: [],
    expected_version: c.conversation.version,
  });
  await tick();
  await tick();
  const envelopes = sent.map((s) => JSON.parse(s.body.toString()));
  expect(envelopes.map((e) => e.type).sort()).toEqual([
    "conversation.created",
    "message.created",
  ]);
  expect(new Set(envelopes.map((e) => e.event_id)).size).toBe(2);
  expect(JSON.stringify(envelopes)).not.toContain("Public café body");
  expect(JSON.stringify(envelopes)).not.toContain("PRIVATE NOTE");
  expect(JSON.stringify(await hooks.deliveries(f.actor))).not.toContain(
    "query",
  );
  const ids = envelopes.map((e) => e.event_id);
  await tick();
  expect(sent).toHaveLength(2);
  expect(
    (await hooks.deliveries(f.actor)).map((d: any) => d.event_id).sort(),
  ).toEqual(ids.sort());
});
test("body opt-in carries only public body and exact raw HMAC; rotation dual24h and retry same event identity", async () => {
  await disableAll();
  sent.length = 0;
  outcome = { status: "retry", code: "REJECTED" };
  const f = await fixture(),
    ep = await hooks.create(f.actor, {
      url: "https://receiver.example.test",
      event_types: ["message.created"],
      include_body: true,
    });
  await f.create();
  await tick();
  const first = sent[0]!,
    firstEnvelope = JSON.parse(first.body.toString());
  expect(firstEnvelope.data.body).toBe("Public café body");
  expect(first.headers["X-OSC-Signature"]).toBe(
    "v1=" +
      createHmac("sha256", ep.secret)
        .update(`${first.headers["X-OSC-Timestamp"]}.`)
        .update(first.body)
        .digest("hex"),
  );
  const d = (await hooks.deliveries(f.actor))[0];
  expect(d.attempts).toBe(1);
  expect(d.state).toBe("queued");
  const rotated = await hooks.rotate(f.actor, ep.id, ep.version);
  await due(d.id);
  outcome = { status: "sent" };
  await tick();
  const dual = sent[1]!;
  expect(dual.headers["X-OSC-Signature"]).toBe(
    [rotated.secret, ep.secret]
      .map(
        (secret) =>
          "v1=" +
          createHmac("sha256", secret)
            .update(`${dual.headers["X-OSC-Timestamp"]}.`)
            .update(dual.body)
            .digest("hex"),
      )
      .join(","),
  );
  expect(JSON.parse(dual.body.toString()).event_id).toBe(
    firstEnvelope.event_id,
  );
  expect(dual.headers["X-OSC-Timestamp"]).not.toBe(
    first.headers["X-OSC-Timestamp"],
  );
  await db.root.query(
    "UPDATE webhook_endpoints SET previous_expires_at=now()-interval'1 second' WHERE id=$1",
    [ep.id],
  );
  const key = randomUUID();
  await hooks.retry(f.actor, d.id, key);
  await hooks.retry(f.actor, d.id, key);
  await tick();
  expect(sent[2]!.headers["X-OSC-Signature"]!.split(",")).toHaveLength(1);
  expect(JSON.parse(sent[2]!.body.toString()).event_id).toBe(
    firstEnvelope.event_id,
  );
  for (const attempt of sent)
    expect(attempt.headers["X-OSC-Event-Id"]).toBe(
      JSON.parse(attempt.body.toString()).event_id,
    );
  expect((await hooks.deliveries(f.actor))[0].manual_retries).toBe(1);
  const row = (
    await db.root.query("SELECT * FROM webhook_endpoints WHERE id=$1", [ep.id])
  ).rows[0];
  expect(row.sealed_secret).not.toContain(rotated.secret);
  expect(row.previous_sealed_secret).toBeNull();
});
test("bounded retries use 1m5m30m2h12h then DLQ and journals contain only safe metadata", async () => {
  await disableAll();
  sent.length = 0;
  outcome = { status: "unknown", code: "TIMEOUT" };
  const f = await fixture();
  await hooks.create(f.actor, {
    url: "https://receiver.example.test?secret=no-leak",
    event_types: ["message.created"],
  });
  await f.create();
  for (let i = 0; i < 6; i++) {
    await tick();
    const d = (await hooks.deliveries(f.actor))[0];
    expect(d.attempts).toBe(i + 1);
    if (i < 5) {
      expect(d.state).toBe("queued");
      const r = (
        await db.root.query(
          "SELECT due_at,finished_at FROM webhook_deliveries WHERE id=$1",
          [d.id],
        )
      ).rows[0];
      expect(Math.round((r.due_at - r.finished_at) / 1000)).toBe(
        [60, 300, 1800, 7200, 43200][i],
      );
      await due(d.id);
    } else expect(d.state).toBe("dead");
  }
  expect(sent).toHaveLength(6);
  const journal = (
    await db.root.query("SELECT * FROM webhook_journal WHERE workspace_id=$1", [
      f.actor.workspaceId,
    ])
  ).rows;
  expect(journal).toHaveLength(6);
  expect(journal.every((r) => r.state === "unknown")).toBe(true);
  expect(JSON.stringify(journal)).not.toContain("no-leak");
  expect(JSON.stringify(journal)).not.toContain("Public café");
});
test("blocked visitor, disabled site, endpoint removal and fresh admin access suppress sends", async () => {
  await disableAll();
  sent.length = 0;
  outcome = { status: "retry", code: "REJECTED" };
  const f = await fixture(),
    ep = await hooks.create(f.actor, {
      url: "https://receiver.example.test",
      event_types: ["message.created"],
    });
  await f.create();
  await tick();
  const d = (await hooks.deliveries(f.actor))[0];
  await due(d.id);
  await db.root.query("UPDATE visitors SET blocked_at=now() WHERE id=$1", [
    f.visitor.visitorId,
  ]);
  await tick();
  expect(sent).toHaveLength(1);
  expect((await hooks.deliveries(f.actor))[0].state).toBe("suppressed");
  const agent = (await db.member("agent", f.actor.workspaceId)).actor;
  await expect(hooks.list(agent)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    hooks.update(agent, ep.id, { expected_version: 1, enabled: false }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await hooks.remove(f.actor, ep.id, 1);
  expect(await hooks.list(f.actor)).toEqual([]);
});
test("assignment outgoing data uses historic producer snapshot and resolved canonical timestamp", async () => {
  await disableAll();
  sent.length = 0;
  outcome = { status: "sent" };
  const f = await fixture(),
    a = (await db.member("agent", f.actor.workspaceId)).actor,
    b = (await db.member("agent", f.actor.workspaceId)).actor;
  await hooks.create(f.actor, {
    url: "https://receiver.example.test",
    event_types: ["conversation.assigned", "conversation.resolved"],
  });
  let c = (await f.create()).conversation;
  c = await f.chat.assign(f.actor, c.id, a.membershipId, c.version);
  c = await f.chat.assign(f.actor, c.id, b.membershipId, c.version);
  await f.chat.status(f.actor, c.id, "resolved", c.version);
  await tick();
  await tick();
  await tick();
  const e = sent.map((s) => JSON.parse(s.body.toString()));
  expect(
    e
      .filter((x) => x.type === "conversation.assigned")
      .map((x) => x.data.assignee_membership_id)
      .sort(),
  ).toEqual([a.membershipId, b.membershipId].sort());
  const resolved = e.find((x) => x.type === "conversation.resolved");
  const canonical = (
    await db.root.query(
      "SELECT created_at FROM conversation_events WHERE conversation_id=$1 AND type='conversation.status_changed'",
      [c.id],
    )
  ).rows[0];
  expect(resolved.occurred_at).toBe(canonical.created_at.toISOString());
});
test("expired rotation ciphertext is removed by tick even when endpoint has no pending deliveries", async () => {
  await disableAll();
  const f = await fixture(),
    ep = await hooks.create(f.actor, {
      url: "https://receiver.example.test",
      event_types: ["message.created"],
    });
  expect(ep.previous_valid_until).toBeNull();
  const rotated = await hooks.rotate(f.actor, ep.id, 1);
  expect((await hooks.list(f.actor))[0]!.previous_valid_until).toBe(
    rotated.previous_valid_until,
  );
  const before = (
    await db.root.query(
      "SELECT previous_expires_at,rotated_at FROM webhook_endpoints WHERE id=$1",
      [ep.id],
    )
  ).rows[0];
  expect(before.previous_expires_at - before.rotated_at).toBe(86400000);
  await db.root.query(
    "UPDATE webhook_endpoints SET previous_expires_at=now()-interval'1 second' WHERE id=$1",
    [ep.id],
  );
  await tick();
  expect(
    (
      await db.root.query(
        "SELECT previous_sealed_secret FROM webhook_endpoints WHERE id=$1",
        [ep.id],
      )
    ).rows[0].previous_sealed_secret,
  ).toBeNull();
  expect(rotated.previous_valid_until).toBe(
    before.previous_expires_at.toISOString(),
  );
  expect((await hooks.list(f.actor))[0]!.previous_valid_until).toBeNull();
  const audit = (
    await db.root.query(
      "SELECT safe_metadata FROM audit_events WHERE resource_id=$1 AND action='webhook.rotated'",
      [ep.id],
    )
  ).rows[0];
  expect(audit.safe_metadata).toMatchObject({
    endpoint_version: rotated.version,
    secret_version: 2,
  });
});
test("endpoint version and visitor are rechecked after DNS validation immediately before physical send", async () => {
  await disableAll();
  sent.length = 0;
  const f = await fixture();
  let change = false;
  const guarded = new WebhooksService(
    db.pool,
    {
      ...port,
      validate: async () => {
        if (change) {
          change = false;
          await db.root.query(
            "UPDATE visitors SET blocked_at=now() WHERE id=$1",
            [f.visitor.visitorId],
          );
        }
      },
    },
    { masterKey: db.config.masterKey, publicUrl: db.config.publicUrl },
  );
  try {
    await guarded.create(f.actor, {
      url: "https://receiver.example.test",
      event_types: ["message.created"],
      include_body: true,
    });
    await f.create();
    change = true;
    await guarded.tick(db.jobs);
    expect(sent).toHaveLength(0);
    expect((await hooks.deliveries(f.actor))[0].state).toBe("suppressed");
  } finally {
    await guarded.stop();
  }
});
test("expired lease journals unknown outcome and late completion cannot overwrite newer successful fence", async () => {
  await disableAll();
  const f = await fixture();
  let entered!: () => void, release!: (r: WebhookResult) => void;
  const ready = new Promise<void>((r) => (entered = r));
  const old = new WebhooksService(
    db.pool,
    {
      ...port,
      post: async (input) => {
        if (!(await input.preSend())) return { status: "suppressed" };
        entered();
        return new Promise<any>((r) => (release = r));
      },
    },
    { masterKey: db.config.masterKey, publicUrl: db.config.publicUrl },
  );
  const newer = new WebhooksService(
    db.pool,
    {
      ...port,
      post: async (input) => ({
        status: (await input.preSend()) ? "sent" : "suppressed",
      }),
    },
    { masterKey: db.config.masterKey, publicUrl: db.config.publicUrl },
  );
  try {
    await old.create(f.actor, {
      url: "https://receiver.example.test",
      event_types: ["message.created"],
    });
    await f.create();
    const running = old.tick(db.jobs);
    await ready;
    const d = (await hooks.deliveries(f.actor))[0];
    await db.root.query(
      "UPDATE webhook_deliveries SET lease_until=clock_timestamp()-interval'1 second' WHERE id=$1",
      [d.id],
    );
    await newer.tick(db.jobs);
    release({ status: "retry", code: "REJECTED" });
    await running;
    const final = (await hooks.deliveries(f.actor))[0];
    expect(final.state).toBe("sent");
    expect(final.attempts).toBe(2);
    expect(
      (
        await db.root.query(
          "SELECT state FROM webhook_journal WHERE delivery_id=$1 ORDER BY fence",
          [d.id],
        )
      ).rows.map((r) => r.state),
    ).toEqual(["unknown", "sent"]);
  } finally {
    release?.({ status: "unknown", code: "TIMEOUT" });
    await Promise.all([old.stop(), newer.stop()]);
  }
});
test("multiple workers share global2 and per-workspace1 finite leases with no transaction across external IO", async () => {
  await disableAll();
  const fs = await Promise.all([fixture(), fixture(), fixture()]);
  let calls = 0,
    entered!: () => void;
  const ready = new Promise<void>((r) => (entered = r));
  const blockedPort: WebhookPort = {
    ...port,
    post: async (input) => {
      if (!(await input.preSend())) return { status: "suppressed" };
      calls++;
      if (calls === 2) entered();
      return new Promise(() => {});
    },
  };
  const a = new WebhooksService(db.pool, blockedPort, {
      masterKey: db.config.masterKey,
      publicUrl: db.config.publicUrl,
    }),
    b = new WebhooksService(db.pool, blockedPort, {
      masterKey: db.config.masterKey,
      publicUrl: db.config.publicUrl,
    });
  try {
    for (const f of fs) {
      await a.create(f.actor, {
        url: "https://receiver.example.test",
        event_types: ["message.created", "conversation.created"],
      });
      await f.create();
    }
    const running = a.tick(db.jobs);
    await ready;
    await b.tick(db.jobs);
    expect(calls).toBe(2);
    const rows = (
      await db.root.query(
        "SELECT workspace_id FROM webhook_deliveries WHERE lease_until>clock_timestamp()",
      )
    ).rows;
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.workspace_id)).size).toBe(2);
    expect(
      (
        await db.root.query(
          "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND usename='osc_tenant' AND state='idle in transaction'",
        )
      ).rows[0].count,
    ).toBe("0");
    await a.stop();
    await running;
  } finally {
    await Promise.all([a.stop(), b.stop()]);
  }
});
test("webhook CRUD rejects unknown fields, enforces optimistic versions and cross-workspace isolation", async () => {
  await disableAll();
  const f = await fixture(),
    other = (await db.member()).actor;
  await expect(
    hooks.create(f.actor, {
      url: "https://receiver.example.test",
      event_types: ["note.created"],
    } as any),
  ).rejects.toMatchObject({ code: "INVALID_WEBHOOK" });
  await expect(
    hooks.create(f.actor, {
      url: "https://receiver.example.test",
      event_types: ["message.created"],
      surprise: true,
    } as any),
  ).rejects.toMatchObject({ code: "INVALID_WEBHOOK" });
  const ep = await hooks.create(f.actor, {
    url: "https://receiver.example.test",
    event_types: ["message.created"],
  });
  await expect(
    hooks.update(other, ep.id, { expected_version: 1, enabled: false }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  const u = await hooks.update(f.actor, ep.id, {
    expected_version: 1,
    enabled: false,
  });
  expect(u.version).toBe(2);
  expect(u.enabled).toBe(false);
  await expect(hooks.rotate(f.actor, ep.id, 1)).rejects.toMatchObject({
    code: "VERSION_CONFLICT",
  });
  await hooks.remove(f.actor, ep.id, 2);
  expect(await hooks.list(f.actor)).toEqual([]);
  await expect(
    db.jobs.query("SELECT * FROM webhook_deliveries"),
  ).rejects.toMatchObject({ code: "42501" });
  expect(
    (await db.jobs.query("SELECT * FROM due_webhook_workspaces(101)")).rows
      .length,
  ).toBeLessThanOrEqual(100);
});
import { AssignmentService } from "../../packages/domain/src/conversations/assignment.js";
test("automatic assignment producer snapshots the chosen member without changing first visitor message sequence", async () => {
  await disableAll();
  sent.length = 0;
  outcome = { status: "sent" };
  const f = await fixture(),
    a = (await db.member("agent", f.actor.workspaceId)).actor;
  await hooks.create(f.actor, {
    url: "https://receiver.example.test",
    event_types: ["conversation.assigned"],
  });
  const c = await f.create();
  await db.root.query(
    "UPDATE memberships SET available=true,last_seen_at=clock_timestamp() WHERE id=$1",
    [a.membershipId],
  );
  expect(
    await new AssignmentService(db.pool).assignNext(
      f.actor.workspaceId,
      c.conversation.id,
    ),
  ).toMatchObject({ assigned: true, assignee_id: a.membershipId });
  await tick();
  expect(JSON.parse(sent[0]!.body.toString()).data.assignee_membership_id).toBe(
    a.membershipId,
  );
  expect(
    (
      await db.root.query(
        "SELECT seq,type FROM conversation_events WHERE conversation_id=$1 ORDER BY seq LIMIT 1",
        [c.conversation.id],
      )
    ).rows[0],
  ).toMatchObject({ seq: "1", type: "message.created" });
});
test.each(["site", "visitor", "workspace"] as const)(
  "fresh %s lifecycle revocation suppresses a previously queued outgoing delivery",
  async (kind) => {
    await disableAll();
    sent.length = 0;
    outcome = { status: "retry", code: "REJECTED" };
    const f = await fixture();
    await hooks.create(f.actor, {
      url: "https://receiver.example.test",
      event_types: ["message.created"],
      include_body: true,
    });
    await f.create();
    await tick();
    const d = (await hooks.deliveries(f.actor))[0];
    await due(d.id);
    if (kind === "site")
      await db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
        f.site.id,
      ]);
    if (kind === "visitor")
      await db.root.query("UPDATE visitors SET deleted_at=now() WHERE id=$1", [
        f.visitor.visitorId,
      ]);
    if (kind === "workspace")
      await db.root.query(
        "UPDATE workspaces SET lifecycle='deleting' WHERE id=$1",
        [f.actor.workspaceId],
      );
    await tick();
    expect(sent).toHaveLength(1);
    expect(
      (
        await db.root.query(
          "SELECT state FROM webhook_deliveries WHERE id=$1",
          [d.id],
        )
      ).rows[0].state,
    ).toBe("suppressed");
  },
);
test("temporary import gates preserve retries; permanent revocation suppresses only after a physical lease expires", async () => {
  await disableAll();
  sent.length = 0;
  outcome = { status: "retry", code: "REJECTED" };
  const f = await fixture();
  await hooks.create(f.actor, {
    url: "https://receiver.example.test",
    event_types: ["message.created"],
    include_body: true,
  });
  await f.create();
  await tick();
  const d = (await hooks.deliveries(f.actor))[0];
  await due(d.id);
  await db.root.query(
    "UPDATE workspaces SET lifecycle='importing' WHERE id=$1",
    [f.actor.workspaceId],
  );
  await tick();
  expect(
    (
      await db.root.query("SELECT state FROM webhook_deliveries WHERE id=$1", [
        d.id,
      ])
    ).rows[0].state,
  ).toBe("queued");
  await db.root.query(
    "UPDATE workspaces SET lifecycle='deleting' WHERE id=$1",
    [f.actor.workspaceId],
  );
  await db.root.query(
    "UPDATE webhook_deliveries SET state='running',lease_until=clock_timestamp()+interval '1 minute' WHERE id=$1",
    [d.id],
  );
  await db.root.query(
    "UPDATE webhook_journal SET state='started',error_code=NULL,finished_at=NULL WHERE delivery_id=$1",
    [d.id],
  );
  await tick();
  expect(
    (
      await db.root.query("SELECT state FROM webhook_deliveries WHERE id=$1", [
        d.id,
      ])
    ).rows[0].state,
  ).toBe("running");
  expect(
    (
      await db.root.query(
        "SELECT state FROM webhook_journal WHERE delivery_id=$1",
        [d.id],
      )
    ).rows[0].state,
  ).toBe("started");
  await db.root.query(
    "UPDATE webhook_deliveries SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
    [d.id],
  );
  await tick();
  expect(
    (
      await db.root.query("SELECT state FROM webhook_deliveries WHERE id=$1", [
        d.id,
      ])
    ).rows[0].state,
  ).toBe("suppressed");
  expect(
    (
      await db.root.query(
        "SELECT state,error_code FROM webhook_journal WHERE delivery_id=$1",
        [d.id],
      )
    ).rows[0],
  ).toEqual({ state: "unknown", error_code: "TIMEOUT" });
  expect(sent).toHaveLength(1);
});

test("handoff emits catalog metadata only and endpoint mutation after validation postpones send until current policy", async () => {
  await disableAll();
  sent.length = 0;
  outcome = { status: "sent" };
  const f = await fixture();
  let change = false,
    epId = "";
  const guarded = new WebhooksService(
    db.pool,
    {
      ...port,
      validate: async () => {
        if (change) {
          change = false;
          await db.root.query(
            "UPDATE webhook_endpoints SET include_body=false,version=version+1 WHERE id=$1",
            [epId],
          );
        }
      },
    },
    { masterKey: db.config.masterKey, publicUrl: db.config.publicUrl },
  );
  try {
    const ep = await guarded.create(f.actor, {
      url: "https://receiver.example.test",
      event_types: ["message.created", "conversation.handoff"],
      include_body: true,
    });
    epId = ep.id;
    const c = await f.create();
    change = true;
    await guarded.tick(db.jobs);
    expect(sent).toHaveLength(0);
    await guarded.tick(db.jobs);
    expect(JSON.parse(sent[0]!.body.toString()).data).not.toHaveProperty(
      "body",
    );
    await f.chat.assign(
      f.actor,
      c.conversation.id,
      f.actor.membershipId,
      c.conversation.version,
    );
    await f.chat.handoff(
      f.visitor,
      c.conversation.id,
      "Sensitive internal reason",
    );
    await guarded.tick(db.jobs);
    const handoff = JSON.parse(sent[1]!.body.toString());
    expect(handoff.type).toBe("conversation.handoff");
    expect(JSON.stringify(handoff)).not.toContain("Sensitive");
    expect(handoff.data).not.toHaveProperty("body");
    expect(handoff.data.reason).toBe("OTHER");
    expect(Value.Check(WebhookEnvelopeSchema, handoff)).toBe(true);
  } finally {
    await guarded.stop();
  }
});
test("token admin commands use fresh role and support valid365day expiry while cross-tenant lists stay empty", async () => {
  const f = (await db.member()).actor,
    issuer = (await db.member("admin", f.workspaceId)).actor,
    other = (await db.member()).actor;
  const t = await tokens.issue(issuer, {
    name: "Yearly",
    scopes: ["knowledge:write"],
    expires_in_days: 365,
  });
  const row = (
    await db.root.query(
      "SELECT created_at,expires_at FROM api_tokens WHERE id=$1",
      [t.id],
    )
  ).rows[0];
  expect(row.expires_at - row.created_at).toBe(365 * 86400000);
  expect(await tokens.list(other)).toEqual([]);
  await expect(tokens.revoke(other, t.id)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await db.root.query("UPDATE memberships SET role='agent' WHERE id=$1", [
    issuer.membershipId,
  ]);
  await expect(
    tokens.issue(issuer, { name: "No", scopes: ["contacts:read"] }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(tokens.list(issuer)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(tokens.revoke(issuer, t.id)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
});
test("reviewR1 materialization advances beyond100 events with disjoint subscriptions and exact seq1 mapped types", async () => {
  await disableAll();
  sent.length = 0;
  outcome = { status: "sent" };
  const f = await fixture();
  const message = await hooks.create(f.actor, {
    url: "https://receiver.example.test/message",
    event_types: ["message.created"],
  });
  const created = await hooks.create(f.actor, {
    url: "https://receiver.example.test/created",
    event_types: ["conversation.created"],
  });
  await hooks.create(f.actor, {
    url: "https://receiver.example.test/assigned",
    event_types: ["conversation.assigned"],
  });
  const c = await f.create();
  for (let i = 0; i < 100; i++)
    await f.chat.sendMessage(f.visitor, c.conversation.id, {
      body: `Public backlog ${i}`,
      client_message_id: randomUUID(),
      attachment_ids: [],
    });
  await tick();
  await tick();
  const counts = (
    await db.root.query(
      "SELECT endpoint_id,count(*)::integer AS count FROM webhook_deliveries WHERE workspace_id=$1 GROUP BY endpoint_id",
      [f.actor.workspaceId],
    )
  ).rows;
  expect(counts.find((r) => r.endpoint_id === message.id)?.count).toBe(101);
  expect(counts.find((r) => r.endpoint_id === created.id)?.count).toBe(1);
});
test("reviewR1 newly subscribed created sibling gets distinct delivery even when message sibling already exists", async () => {
  await disableAll();
  outcome = { status: "sent" };
  const f = await fixture(),
    ep = await hooks.create(f.actor, {
      url: "https://receiver.example.test",
      event_types: ["message.created"],
    });
  await f.create();
  await tick();
  await hooks.update(f.actor, ep.id, {
    expected_version: 1,
    event_types: ["message.created", "conversation.created"],
  });
  await tick();
  const rows = (
    await db.root.query(
      "SELECT e.event_type,d.event_id FROM webhook_deliveries d JOIN webhook_events e ON e.id=d.event_id WHERE d.endpoint_id=$1",
      [ep.id],
    )
  ).rows;
  expect(rows.map((r) => r.event_type).sort()).toEqual([
    "conversation.created",
    "message.created",
  ]);
  expect(new Set(rows.map((r) => r.event_id)).size).toBe(2);
});
import { createServer, request as tlsRequest } from "node:https";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createWebhookPort } from "../../packages/adapters/src/integrations/webhooks.js";
test.each([
  "blocked",
  "deleted",
  "site",
  "workspace",
  "endpoint",
  "optout",
  "maintenance",
  "lease",
] as const)(
  "reviewR2 final DNS held across %s barrier never sends buffered body to real TLS sandbox",
  async (kind) => {
    await disableAll();
    const f = await fixture(),
      scratch = await mkdtemp("/var/tmp/osc-webhook-final-dns-");
    let service: WebhooksService | undefined,
      server: ReturnType<typeof createServer> | undefined,
      release!: () => void;
    try {
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          `${scratch}/key.pem`,
          "-out",
          `${scratch}/cert.pem`,
          "-days",
          "1",
          "-subj",
          "/CN=receiver.example.test",
          "-addext",
          "subjectAltName=DNS:receiver.example.test",
        ],
        { stdio: "ignore" },
      );
      const key = await readFile(`${scratch}/key.pem`),
        cert = await readFile(`${scratch}/cert.pem`);
      let physicalCalls = 0,
        received = 0,
        receivedBody = Buffer.alloc(0),
        lookups = 0,
        held!: () => void,
        maintenance = false;
      server = createServer({ key, cert }, (req, res) => {
        req.on("data", (b: Buffer) => {
          received += b.length;
          receivedBody = Buffer.concat([receivedBody, b]);
        });
        req.on("end", () => {
          res.writeHead(204);
          res.end();
        });
      });
      await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
      const addr = server.address() as { port: number };
      const ready = new Promise<void>((r) => (held = r)),
        gate = new Promise<void>((r) => (release = r));
      const port = createWebhookPort({
        resolve: async () => {
          if (++lookups === 3) {
            held();
            await gate;
          }
          return [{ address: "8.8.8.8", family: 4 }];
        },
        request: (url, o, cb) => {
          physicalCalls++;
          return tlsRequest(
            {
              hostname: "127.0.0.1",
              port: addr.port,
              path: url.pathname,
              ...o,
              lookup: undefined,
              ca: cert,
            },
            cb,
          );
        },
      });
      service = new WebhooksService(db.pool, port, {
        masterKey: db.config.masterKey,
        publicUrl: db.config.publicUrl,
      });
      const ep = await service.create(f.actor, {
        url: "https://receiver.example.test",
        event_types: ["message.created"],
        include_body: true,
      });
      await f.create();
      const running = service.tick(db.jobs, async () => maintenance);
      await ready;
      if (kind === "blocked")
        await db.root.query(
          "UPDATE visitors SET blocked_at=clock_timestamp() WHERE id=$1",
          [f.visitor.visitorId],
        );
      if (kind === "deleted")
        await db.root.query(
          "UPDATE visitors SET deleted_at=clock_timestamp() WHERE id=$1",
          [f.visitor.visitorId],
        );
      if (kind === "site")
        await db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
          f.site.id,
        ]);
      if (kind === "workspace")
        await db.root.query(
          "UPDATE workspaces SET lifecycle='deleting' WHERE id=$1",
          [f.actor.workspaceId],
        );
      if (kind === "endpoint") await service.remove(f.actor, ep.id, 1);
      if (kind === "optout")
        await service.update(f.actor, ep.id, {
          expected_version: 1,
          include_body: false,
        });
      if (kind === "lease")
        await db.root.query(
          "UPDATE webhook_deliveries SET lease_until=clock_timestamp()-interval'1 second' WHERE workspace_id=$1 AND state='running'",
          [f.actor.workspaceId],
        );
      if (kind === "maintenance") maintenance = true;
      release();
      await running;
      expect(physicalCalls).toBe(0);
      expect(received).toBe(0);
      expect(
        (
          await db.root.query(
            "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND usename='osc_tenant' AND state='idle in transaction'",
          )
        ).rows[0].count,
      ).toBe("0");
      if (kind === "optout") {
        await service.tick(db.jobs);
        expect(physicalCalls).toBe(1);
        expect(received).toBeGreaterThan(0);
        expect(JSON.parse(receivedBody.toString()).data).not.toHaveProperty(
          "body",
        );
      }
    } finally {
      release?.();
      await service?.stop();
      server?.closeAllConnections();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
      await rm(scratch, { recursive: true, force: true });
    }
  },
);
test("reviewR4 allfive published payloads include canonical timestamps and finite safe handoff reason", async () => {
  await disableAll();
  sent.length = 0;
  outcome = { status: "sent" };
  const f = await fixture();
  await hooks.create(f.actor, {
    url: "https://receiver.example.test",
    event_types: [...WEBHOOK_EVENT_TYPES],
    include_body: true,
  });
  let c = (await f.create()).conversation;
  c = await f.chat.assign(f.actor, c.id, f.actor.membershipId, c.version);
  await f.chat.handoff(f.visitor, c.id, "VISITOR_REQUEST");
  c = (await db.root.query("SELECT * FROM conversations WHERE id=$1", [c.id]))
    .rows[0];
  await f.chat.status(f.actor, c.id, "resolved", c.version);
  await db.root.query(
    "UPDATE conversations SET resolved_at=now()+interval'1 day' WHERE id=$1",
    [c.id],
  );
  for (let i = 0; i < 5; i++) await tick();
  const envelopes = sent.map((s) => JSON.parse(s.body.toString()));
  for (const e of envelopes)
    expect(Value.Check(WebhookEnvelopeSchema, e)).toBe(true);
  expect(envelopes.map((e) => e.type).sort()).toEqual(
    [...WEBHOOK_EVENT_TYPES].sort(),
  );
  for (const e of envelopes) {
    expect(e.data.conversation_id).toBe(c.id);
    if (e.type === "conversation.created" || e.type === "message.created")
      expect(e.data.created_at).toBe(e.occurred_at);
    if (e.type === "conversation.created")
      expect(e.data.site_id).toBe(f.site.id);
    if (e.type === "message.created") {
      expect(e.data.sender_kind).toBe("visitor");
      expect(e.data.body).toBe("Public café body");
    }
    if (e.type === "conversation.resolved")
      expect(e.data.resolved_at).toBe(e.occurred_at);
    if (e.type === "conversation.handoff")
      expect(e.data.reason).toBe("VISITOR_REQUEST");
    expect(e.data).not.toHaveProperty("attachments");
    expect(e.data).not.toHaveProperty("contacts");
  }
});

import { Value } from "@sinclair/typebox/value";
import { FormatRegistry } from "@sinclair/typebox";
FormatRegistry.Set("uuid", (value) =>
  /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value),
);
FormatRegistry.Set(
  "date-time",
  (value) =>
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)),
);
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { sealIdentitySecret } from "../../packages/domain/src/identity/assertions.js";
async function seedWebhookCanonical(workspaceId: string, userId: string) {
  await db.root.query(
    "INSERT INTO workspaces(id,name,mode)VALUES($1,'Discovery fixture','selfhosted')",
    [workspaceId],
  );
  await db.root.query(
    "INSERT INTO memberships(workspace_id,user_id,role)VALUES($1,$2,'owner')",
    [workspaceId, userId],
  );
  return withTenant(db.pool, workspaceId, async (tx) => {
    const site = (
      await tx.query(
        "INSERT INTO sites(workspace_id,name)VALUES($1,'Discovery')RETURNING id",
        [workspaceId],
      )
    ).rows[0];
    const visitor = (
      await tx.query(
        "INSERT INTO visitors(workspace_id,site_id)VALUES($1,$2)RETURNING id",
        [workspaceId, site.id],
      )
    ).rows[0];
    const conversation = (
      await tx.query(
        "INSERT INTO conversations(workspace_id,site_id,visitor_id,next_seq,last_public_seq)VALUES($1,$2,$3,2,1)RETURNING id",
        [workspaceId, site.id, visitor.id],
      )
    ).rows[0];
    const endpoint = randomUUID(),
      event = randomUUID(),
      secret = `osc_wh_${randomUUID()}`;
    await tx.query(
      "INSERT INTO webhook_endpoints(id,workspace_id,url,event_types,sealed_secret,created_at)VALUES($1,$2,$3,$4,$5,now()-interval'1 second')",
      [
        endpoint,
        workspaceId,
        "https://receiver.example.test",
        ["message.created"],
        sealIdentitySecret(
          secret,
          db.config.masterKey,
          JSON.stringify(["webhook.secret", workspaceId, endpoint, 1]),
        ),
      ],
    );
    const message = (
      await tx.query(
        "INSERT INTO messages(workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,sender_id,visibility,body,client_message_id)VALUES($1,$2,$3,1,1,'visitor',$4,'public','Public synthetic discovery message',$5)RETURNING *",
        [workspaceId, site.id, conversation.id, visitor.id, randomUUID()],
      )
    ).rows[0];
    await tx.query(
      "INSERT INTO conversation_events(id,workspace_id,site_id,conversation_id,seq,public_seq,type,payload)VALUES($1,$2,$3,$4,1,1,'message.created',$5)",
      [
        event,
        workspaceId,
        site.id,
        conversation.id,
        JSON.stringify({ message }),
      ],
    );
    await tx.query(
      "INSERT INTO outbox_events(id,workspace_id,aggregate_id,event_type,dedupe_key,payload)VALUES($1,$2,$3,'message.created',$4,$5)",
      [
        event,
        workspaceId,
        conversation.id,
        event,
        JSON.stringify({ event_id: event, conversation_id: conversation.id }),
      ],
    );
    return {
      workspaceId,
      site: site.id,
      visitor: visitor.id,
      conversation: conversation.id,
      message: message.id,
      event,
      endpoint,
    };
  });
}
test("reviewR5 onehundred blocked/deleted ordered workspaces cannot starve healthy workspace101 before first delivery", async () => {
  await disableAll();
  sent.length = 0;
  outcome = { status: "sent" };
  const owner = (await db.member()).actor,
    seeds: Awaited<ReturnType<typeof seedWebhookCanonical>>[] = [];
  for (let i = 1; i <= 101; i++)
    seeds.push(
      await seedWebhookCanonical(
        `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        owner.userId,
      ),
    );
  const ineligible = seeds.slice(0, 100);
  await db.root.query(
    "UPDATE visitors SET blocked_at=clock_timestamp() WHERE id=ANY($1::uuid[])",
    [ineligible.filter((_, i) => i % 2 === 0).map((s) => s.visitor)],
  );
  await db.root.query(
    "UPDATE visitors SET deleted_at=clock_timestamp() WHERE id=ANY($1::uuid[])",
    [ineligible.filter((_, i) => i % 2 !== 0).map((s) => s.visitor)],
  );
  const healthy = seeds[100]!;
  await tick();
  expect(
    (
      await db.root.query(
        "SELECT count(*)::integer AS count FROM webhook_deliveries WHERE workspace_id=$1",
        [healthy.workspaceId],
      )
    ).rows[0].count,
  ).toBe(1);
  await tick();
  expect(
    (
      await db.root.query(
        "SELECT count(*)::integer AS count FROM webhook_deliveries WHERE workspace_id=$1",
        [healthy.workspaceId],
      )
    ).rows[0].count,
  ).toBe(1);
  expect(
    (
      await db.root.query(
        "SELECT count(*)::integer AS count FROM webhook_deliveries WHERE workspace_id=ANY($1::uuid[])",
        [ineligible.map((s) => s.workspaceId)],
      )
    ).rows[0].count,
  ).toBe(0);
  expect(sent).toHaveLength(1);
  expect(JSON.parse(sent[0]!.body.toString()).data.conversation_id).toBe(
    healthy.conversation,
  );
});
test("reviewR5 discovery excludes canonical schema/public message/context mismatches before the bounded workspace budget", async () => {
  await disableAll();
  const user = (await db.member()).actor.userId;
  const cases = [
      "site",
      "schema",
      "event_public",
      "message_visibility",
      "message_id",
      "sender_kind",
      "message_public",
      "outbox",
    ] as const,
    seeds: Awaited<ReturnType<typeof seedWebhookCanonical>>[] = [];
  for (const kind of cases) {
    const s = await seedWebhookCanonical(randomUUID(), user);
    seeds.push(s);
    if (kind === "site")
      await db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
        s.site,
      ]);
    if (kind === "schema")
      await db.root.query(
        "UPDATE conversation_events SET schema_version=2 WHERE id=$1",
        [s.event],
      );
    if (kind === "event_public")
      await db.root.query(
        "UPDATE conversation_events SET public_seq=NULL WHERE id=$1",
        [s.event],
      );
    if (kind === "message_visibility")
      await db.root.query(
        "UPDATE messages SET visibility='private' WHERE id=$1",
        [s.message],
      );
    if (kind === "message_id")
      await db.root.query(
        "UPDATE conversation_events SET payload=jsonb_set(payload,'{message,id}',to_jsonb($2::text)) WHERE id=$1",
        [s.event, randomUUID()],
      );
    if (kind === "sender_kind")
      await db.root.query(
        "UPDATE conversation_events SET payload=jsonb_set(payload,'{message,sender_kind}','\"agent\"') WHERE id=$1",
        [s.event],
      );
    if (kind === "message_public")
      await db.root.query("UPDATE messages SET public_seq=2 WHERE id=$1", [
        s.message,
      ]);
    if (kind === "outbox")
      await db.root.query(
        "UPDATE outbox_events SET event_type='note.created' WHERE id=$1",
        [s.event],
      );
  }
  const found = (
    await db.jobs.query("SELECT * FROM due_webhook_workspaces(100)")
  ).rows;
  expect(
    found.filter((r) => seeds.some((s) => s.workspaceId === r.workspace_id)),
  ).toEqual([]);
});
import { PostgresOperations } from "../../scripts/operations/postgres.js";
import { schemaReady } from "../../packages/db/src/migrate.js";
test("reviewR5 revised fresh migration passes existing restore verifier and preserves metadata-only job grants", async () => {
  const ops = new PostgresOperations(db.config.migrationUrl, async () => {
    throw new Error("Verification must not invoke external tools");
  });
  try {
    expect(await schemaReady(db.root)).toBe(true);
    const manifest = await ops.migrations();
    expect(
      manifest.find(
        (r) => r.filename === "0037-integration-tokens-webhooks.sql",
      )?.checksum,
    ).toBe(
      createHash("sha256")
        .update(
          await readFile(
            "packages/db/migrations/0037-integration-tokens-webhooks.sql",
          ),
        )
        .digest("hex"),
    );
    await expect(ops.verify(manifest, false)).resolves.toBeUndefined();
    const fn = (
      await db.root.query(
        "SELECT p.prosecdef,p.proconfig,has_function_privilege('osc_job',p.oid,'EXECUTE') AS job,has_function_privilege('osc_tenant',p.oid,'EXECUTE') AS tenant,has_function_privilege('osc_auth',p.oid,'EXECUTE') AS auth FROM pg_proc p WHERE p.oid='due_webhook_workspaces(integer)'::regprocedure",
      )
    ).rows[0];
    expect(fn).toMatchObject({
      prosecdef: true,
      proconfig: ["search_path=public, pg_temp"],
      job: true,
      tenant: false,
      auth: false,
    });
    await expect(
      db.jobs.query("SELECT * FROM webhook_endpoints"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      db.auth.query("SELECT * FROM due_webhook_workspaces(1)"),
    ).rejects.toMatchObject({ code: "42501" });
  } finally {
    await ops.close();
  }
});
test("reviewR6 canonical microsecond ordering materializes a later event in the same millisecond exactly once and excludes a future endpoint", async () => {
  await disableAll();
  sent.length = 0;
  outcome = { status: "sent" };
  const user = (await db.member()).actor.userId,
    seed = await seedWebhookCanonical(randomUUID(), user);
  const eventAt = "2026-10-12T12:00:00.123900Z",
    endpointAt = "2026-10-12T12:00:00.123100Z",
    futureAt = "2026-10-12T12:00:00.123950Z",
    futureEndpoint = randomUUID();
  await db.root.query(
    "UPDATE webhook_endpoints SET created_at=$2::timestamptz WHERE id=$1",
    [seed.endpoint, endpointAt],
  );
  await db.root.query(
    "UPDATE conversation_events SET created_at=$2::timestamptz WHERE id=$1",
    [seed.event, eventAt],
  );
  await withTenant(db.pool, seed.workspaceId, (tx) =>
    tx.query(
      "INSERT INTO webhook_endpoints(id,workspace_id,url,event_types,sealed_secret,created_at)VALUES($1,$2,$3,$4,$5,$6::timestamptz)",
      [
        futureEndpoint,
        seed.workspaceId,
        "https://receiver.example.test/future",
        ["message.created"],
        sealIdentitySecret(
          "future-fixture-secret",
          db.config.masterKey,
          JSON.stringify([
            "webhook.secret",
            seed.workspaceId,
            futureEndpoint,
            1,
          ]),
        ),
        futureAt,
      ],
    ),
  );
  const comparison = (
    await db.root.query(
      "SELECT p.created_at<e.created_at AS before,e.created_at FROM webhook_endpoints p JOIN conversation_events e ON e.workspace_id=p.workspace_id WHERE p.id=$1 AND e.id=$2",
      [seed.endpoint, seed.event],
    )
  ).rows[0];
  expect(comparison.before).toBe(true);
  expect(comparison.created_at.toISOString()).toBe("2026-10-12T12:00:00.123Z");
  expect(
    (await db.jobs.query("SELECT * FROM due_webhook_workspaces(100)")).rows,
  ).toContainEqual({ workspace_id: seed.workspaceId });
  await tick();
  await tick();
  const deliveries = (
    await db.root.query(
      "SELECT endpoint_id FROM webhook_deliveries WHERE workspace_id=$1",
      [seed.workspaceId],
    )
  ).rows;
  expect(deliveries).toEqual([{ endpoint_id: seed.endpoint }]);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.url).not.toContain("/future");
  expect(
    (await db.jobs.query("SELECT * FROM due_webhook_workspaces(100)")).rows,
  ).not.toContainEqual({ workspace_id: seed.workspaceId });
});
