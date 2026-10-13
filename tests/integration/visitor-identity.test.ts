import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { Pool } from "pg";
import Fastify from "fastify";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { migrate } from "../../packages/db/src/migrate.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
import { createAuth } from "../../apps/api/src/plugins/auth.js";
import type { DomainError } from "../../packages/contracts/src/common.js";
const config = testConfig();
const root = new Pool({ connectionString: config.migrationUrl });
const pool = new Pool({ connectionString: config.tenantUrl });
const auth = new Pool({ connectionString: config.authUrl });
const visitors = new VisitorService(pool, auth, config);
beforeAll(() =>
  migrate(config.migrationUrl, [
    config.tenantUrl,
    config.authUrl,
    config.jobUrl,
    config.realtimeUrl,
  ]),
);
afterAll(async () => {
  await Promise.all([root.end(), pool.end(), auth.end()]);
});
async function fixture() {
  const { actor } = await memberFixture();
  const site = await new WorkspacesService(pool).createSite(actor, {
    name: "Identity",
    origin: "http://localhost:4000",
  });
  const session = await visitors.createSession(
    site.public_key,
    "http://localhost:4000",
  );
  const visitor = await visitors.authenticate(session.token);
  return { actor, site, session, visitor };
}
function assertion(
  site: any,
  secret: string,
  id: string,
  changes: Record<string, unknown> = {},
) {
  const payload = {
    site_key: site.public_key,
    external_user_id: id,
    exp: Math.floor(Date.now() / 1000) + 240,
    nonce: randomUUID(),
    ...changes,
  };
  return {
    ...payload,
    signature: createHmac("sha256", secret)
      .update(JSON.stringify(payload))
      .digest("hex"),
  };
}
async function signing(f: Awaited<ReturnType<typeof fixture>>) {
  return visitors.rotateIdentityKey(f.actor, f.site.id);
}
test("nonce remains consumed throughout the accepted clock-skew window", async () => {
  const f = await fixture(),
    key = await signing(f);
  const now = Date.now(),
    clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const input = assertion(f.site, key.secret, "grace-window", {
      exp: Math.floor(now / 1000) - 30,
    });
    const result = await visitors.identifyVisitor(f.visitor, input);
    await expect(
      visitors.identifyVisitor(
        await visitors.authenticate(result.token),
        input,
      ),
    ).rejects.toMatchObject({ code: "ASSERTION_REPLAYED" });
  } finally {
    clock.mockRestore();
  }
});
test("a cached member cannot rotate identity credentials after workspace deletion begins", async () => {
  const f = await fixture();
  await root.query("UPDATE workspaces SET lifecycle='deleting'WHERE id=$1", [
    f.actor.workspaceId,
  ]);
  await expect(
    visitors.rotateIdentityKey(f.actor, f.site.id),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});
test("identify rejects forged, expired, overlong and wrong-site assertions before assigning identity", async () => {
  const f = await fixture(),
    key = await signing(f);
  for (const input of [
    assertion(f.site, "forged", "customer"),
    assertion(f.site, key.secret, "customer", {
      exp: Math.floor(Date.now() / 1000) - 60,
    }),
    assertion(f.site, key.secret, "customer", {
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
    assertion(
      { ...f.site, public_key: "a".repeat(48) },
      key.secret,
      "customer",
    ),
  ]) {
    await expect(
      visitors.identifyVisitor(f.visitor, input),
    ).rejects.toMatchObject({ code: "INVALID_ASSERTION" });
  }
  expect(
    (
      await root.query("SELECT external_user_id FROM visitors WHERE id=$1", [
        f.visitor.visitorId,
      ])
    ).rows[0].external_user_id,
  ).toBeNull();
});
test("identify consumes nonce once, rotates token, and never merges a different anonymous visitor's history", async () => {
  const f = await fixture(),
    key = await signing(f),
    input = assertion(f.site, key.secret, "customer");
  const result = await visitors.identifyVisitor(f.visitor, input);
  expect(result.history_policy).toBe("attached");
  const identified = await visitors.authenticate(result.token);
  expect(identified.visitorId).toBe(f.visitor.visitorId);
  await expect(visitors.authenticate(f.session.token)).rejects.toMatchObject({
    code: "INVALID_SESSION",
  });
  await expect(
    visitors.identifyVisitor(identified, input),
  ).rejects.toMatchObject({ code: "ASSERTION_REPLAYED" });
  const otherSession = await visitors.createSession(
      f.site.public_key,
      "http://localhost:4000",
    ),
    other = await visitors.authenticate(otherSession.token);
  const chat = new ConversationsService(pool);
  const conversation = await chat.createConversation(
    other,
    {
      first_message: {
        client_message_id: randomUUID(),
        body: "anonymous history",
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  const existing = await visitors.identifyVisitor(
    other,
    assertion(f.site, key.secret, "customer"),
  );
  expect(existing.history_policy).toBe("separate");
  const switched = await visitors.authenticate(existing.token);
  expect(switched.visitorId).toBe(identified.visitorId);
  await expect(
    chat.getConversation(switched, conversation.conversation.id),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(
    (
      await root.query("SELECT external_user_id FROM visitors WHERE id=$1", [
        other.visitorId,
      ])
    ).rows[0].external_user_id,
  ).toBeNull();
});
test("concurrent assertions with a shared nonce admit one exchange only", async () => {
  const f = await fixture(),
    key = await signing(f),
    input = assertion(f.site, key.secret, "customer");
  const second = await visitors.authenticate(
    (await visitors.createSession(f.site.public_key, "http://localhost:4000"))
      .token,
  );
  const outcomes = await Promise.allSettled([
    visitors.identifyVisitor(f.visitor, input),
    visitors.identifyVisitor(second, input),
  ]);
  expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(
    (outcomes.find((x) => x.status === "rejected") as PromiseRejectedResult)
      .reason.code,
  ).toBe("ASSERTION_REPLAYED");
});
test("identity switching never rebinds an already identified visitor and current issuer role controls signing-key rotation", async () => {
  const f = await fixture(),
    key = await signing(f);
  const first = await visitors.identifyVisitor(
    f.visitor,
    assertion(f.site, key.secret, "one"),
  );
  const actor = await visitors.authenticate(first.token);
  const second = await visitors.identifyVisitor(
    actor,
    assertion(f.site, key.secret, "two"),
  );
  expect(second.history_policy).toBe("separate");
  expect((await visitors.authenticate(second.token)).visitorId).not.toBe(
    actor.visitorId,
  );
  expect(
    (
      await root.query("SELECT external_user_id FROM visitors WHERE id=$1", [
        actor.visitorId,
      ])
    ).rows[0].external_user_id,
  ).toBe("one");
  await root.query("UPDATE memberships SET role='agent' WHERE id=$1", [
    f.actor.membershipId,
  ]);
  await expect(signing(f)).rejects.toMatchObject({ code: "FORBIDDEN" });
  const audit = (
    await root.query(
      "SELECT actor_ref,safe_metadata FROM audit_events WHERE workspace_id=$1 AND action='identity.key_rotated'",
      [f.actor.workspaceId],
    )
  ).rows[0];
  expect(audit.actor_ref.membership_id).toBe(f.actor.membershipId);
  expect(JSON.stringify(audit)).not.toContain(key.secret);
});
test("reset revokes the shared old session across tabs and creates a fresh anonymous visitor", async () => {
  const f = await fixture(),
    newSession = await visitors.resetVisitor(f.visitor);
  await expect(visitors.authenticate(f.session.token)).rejects.toMatchObject({
    code: "INVALID_SESSION",
  });
  expect((await visitors.authenticate(newSession.token)).visitorId).not.toBe(
    f.visitor.visitorId,
  );
  await expect(visitors.resetVisitor(f.visitor)).rejects.toMatchObject({
    code: "INVALID_SESSION",
  });
});
test("same email never joins visitors, verification and continuation are different single-use purposes", async () => {
  const f = await fixture();
  const { EmailLinksService } = await import(
    "../../packages/domain/src/identity/email-links.js"
  );
  const sent: any[] = [];
  const email = new EmailLinksService(pool, auth, config, {
    send: async (message: any) => {
      sent.push(message);
    },
  });
  const second = await visitors.authenticate(
    (await visitors.createSession(f.site.public_key, "http://localhost:4000"))
      .token,
  );
  await email.requestEmailLink(f.visitor, "shared@example.test");
  await email.requestEmailLink(second, "shared@example.test");
  const token = (message: any) => new URL(message.url).hash.slice(1);
  expect(
    (
      await visitors.authenticate(
        (
          await email.exchangeEmailLink(token(sent[1]))
        ).token,
      )
    ).visitorId,
  ).toBe(second.visitorId);
  await expect(email.exchangeEmailLink(token(sent[1]))).rejects.toMatchObject({
    code: "EMAIL_LINK_INVALID",
  });
  await email.requestEmailLink(
    f.visitor,
    "shared@example.test",
    "verification",
  );
  await expect(email.exchangeEmailLink(token(sent[2]))).rejects.toMatchObject({
    code: "EMAIL_LINK_INVALID",
  });
  await email.verifyEmailLink(token(sent[2]));
  expect(
    (
      await root.query(
        "SELECT email_verified_at FROM contacts WHERE visitor_id=$1",
        [f.visitor.visitorId],
      )
    ).rows[0].email_verified_at,
  ).not.toBeNull();
  expect(
    (
      await root.query(
        "SELECT email_verified_at FROM contacts WHERE visitor_id=$1",
        [second.visitorId],
      )
    ).rows[0].email_verified_at,
  ).toBeNull();
});
test("email links expire, are capped per session, are revoked on reset, and continuation sessions have a hard one-hour expiry", async () => {
  const f = await fixture();
  const { EmailLinksService } = await import(
    "../../packages/domain/src/identity/email-links.js"
  );
  const sent: any[] = [];
  const email = new EmailLinksService(pool, auth, config, {
    send: async (message: any) => {
      sent.push(message);
    },
  });
  const token = (n: number) => new URL(sent[n].url).hash.slice(1);
  await email.requestEmailLink(f.visitor, "person@example.test");
  await root.query(
    "UPDATE visitor_email_links SET expires_at=now()-interval'1 second' WHERE visitor_id=$1",
    [f.visitor.visitorId],
  );
  await expect(email.exchangeEmailLink(token(0))).rejects.toMatchObject({
    code: "EMAIL_LINK_INVALID",
  });
  await email.requestEmailLink(f.visitor, "person@example.test");
  const continued = await email.exchangeEmailLink(token(1));
  expect(
    new Date(continued.expires_at).getTime() - Date.now(),
  ).toBeLessThanOrEqual(3600000);
  await email.requestEmailLink(f.visitor, "person@example.test");
  await email.requestEmailLink(f.visitor, "person@example.test");
  expect(sent).toHaveLength(3);
  await visitors.resetVisitor(f.visitor);
  await expect(email.exchangeEmailLink(token(2))).rejects.toMatchObject({
    code: "EMAIL_LINK_INVALID",
  });
});
test("email scanner GET does not consume; exchange rejects wrong origin and responds without secrets in landing URL", async () => {
  const f = await fixture();
  const { registerVisitorIdentity } = await import(
    "../../apps/api/src/routes/visitor-identity.js"
  );
  const sent: any[] = [];
  const app = Fastify({ logger: false });
  app.setErrorHandler((err, _, reply) => {
    const e = err as DomainError;
    return reply.code(e.status ?? 500).send({ code: e.code });
  });
  await registerVisitorIdentity(
    app,
    config,
    createAuth(auth, config),
    auth,
    pool,
    {
      send: async (message: any) => {
        sent.push(message);
      },
    },
  );
  try {
    const headers = {
      origin: config.widgetUrl,
      authorization: `Bearer ${f.session.token}`,
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/widget/email/request",
          headers,
          payload: { email: "person@example.test" },
        })
      ).statusCode,
    ).toBe(202);
    const url = new URL(sent[0].url),
      token = url.hash.slice(1);
    expect(url.search).toBe("");
    const landing = await app.inject({ url: url.pathname });
    expect(landing.statusCode).toBe(200);
    expect(landing.headers["referrer-policy"]).toBe("no-referrer");
    expect(landing.headers["cache-control"]).toBe("no-store");
    expect(landing.body).toContain("history.replaceState");
    expect(landing.body).not.toContain(token);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/widget/email/exchange",
          headers: { origin: "https://evil.example" },
          payload: { token },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/widget/email/exchange",
          headers: { origin: config.widgetUrl },
          payload: { token },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/widget/email/exchange",
          headers: { origin: config.widgetUrl },
          payload: { token },
        })
      ).statusCode,
    ).toBe(409);
  } finally {
    await app.close();
  }
});
test("visitor and member contacts retain verification only for the same normalized email and fence same-site and tenant ownership", async () => {
  const f = await fixture();
  const { ContactsService } = await import(
    "../../packages/domain/src/identity/contacts.js"
  );
  const contacts = new ContactsService(pool);
  const saved = await contacts.updateVisitorContact(f.visitor, {
    display_name: "  Visitor  ",
    phone: "+1 123",
    email: " FIRST@EXAMPLE.TEST ",
  });
  expect(saved).toMatchObject({
    display_name: "Visitor",
    email: "first@example.test",
    phone: "+1 123",
    email_verified_at: null,
  });
  await root.query("UPDATE contacts SET email_verified_at=now()WHERE id=$1", [
    saved.id,
  ]);
  expect(
    (
      await contacts.updateMemberContact(f.actor, saved.id, {
        email: "FIRST@example.test",
      })
    ).email_verified_at,
  ).not.toBeNull();
  expect(
    (
      await contacts.updateMemberContact(f.actor, saved.id, {
        email: "second@example.test",
      })
    ).email_verified_at,
  ).toBeNull();
  const other = await visitors.authenticate(
    (await visitors.createSession(f.site.public_key, "http://localhost:4000"))
      .token,
  );
  expect((await contacts.getVisitorContact(other)).email).toBeNull();
  await expect(
    contacts.updateVisitorContact(
      { ...other, visitorId: f.visitor.visitorId },
      { phone: "stolen" },
    ),
  ).rejects.toMatchObject({ code: "INVALID_SESSION" });
  const otherWorkspace = await fixture();
  await expect(
    contacts.updateMemberContact(otherWorkspace.actor, saved.id, {
      phone: "stolen",
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await root.query("UPDATE memberships SET state='suspended'WHERE id=$1", [
    f.actor.membershipId,
  ]);
  await expect(contacts.list(f.actor)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});
test("a changed email, block, or deletion prevents consuming outstanding email capabilities", async () => {
  const { EmailLinksService } = await import(
    "../../packages/domain/src/identity/email-links.js"
  );
  const { ContactsService } = await import(
    "../../packages/domain/src/identity/contacts.js"
  );
  const sent: any[] = [];
  const links = new EmailLinksService(pool, auth, config, {
    send: async (message: any) => {
      sent.push(message);
    },
  });
  for (const barrier of ["email", "blocked_at", "deleted_at"]) {
    const f = await fixture();
    await links.requestEmailLink(f.visitor, "first@example.test");
    if (barrier === "email")
      await new ContactsService(pool).updateVisitorContact(f.visitor, {
        email: "second@example.test",
      });
    else
      await root.query(`UPDATE visitors SET ${barrier}=now() WHERE id=$1`, [
        f.visitor.visitorId,
      ]);
    await expect(
      links.exchangeEmailLink(new URL(sent.at(-1).url).hash.slice(1)),
    ).rejects.toMatchObject({ code: "EMAIL_LINK_INVALID" });
  }
});
test("parallel continuation POSTs consume once and activity never extends the one-hour hard expiry", async () => {
  const f = await fixture();
  const { EmailLinksService } = await import(
    "../../packages/domain/src/identity/email-links.js"
  );
  let token = "";
  const links = new EmailLinksService(pool, auth, config, {
    send: async (message: any) => {
      token = new URL(message.url).hash.slice(1);
    },
  });
  await links.requestEmailLink(f.visitor, "person@example.test");
  const outcomes = await Promise.allSettled([
    links.exchangeEmailLink(token),
    links.exchangeEmailLink(token),
  ]);
  expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(
    (outcomes.find((x) => x.status === "rejected") as PromiseRejectedResult)
      .reason.code,
  ).toBe("EMAIL_LINK_INVALID");
  const session = (
    outcomes.find((x) => x.status === "fulfilled") as PromiseFulfilledResult<{
      token: string;
      expires_at: Date;
    }>
  ).value;
  const continued = await visitors.authenticate(session.token);
  await root.query(
    "UPDATE visitor_sessions SET last_seen_at=now()-interval'10 minutes'WHERE id=$1",
    [continued.sessionId],
  );
  const { ContactsService } = await import(
    "../../packages/domain/src/identity/contacts.js"
  );
  await new ContactsService(pool).getVisitorContact(continued);
  const row = (
    await root.query(
      "SELECT expires_at,hard_expires_at FROM visitor_sessions WHERE id=$1",
      [continued.sessionId],
    )
  ).rows[0];
  expect(row.expires_at).toEqual(row.hard_expires_at);
  await root.query(
    "UPDATE visitor_sessions SET expires_at=now()-interval'1 second'WHERE id=$1",
    [continued.sessionId],
  );
  await expect(visitors.authenticate(session.token)).rejects.toMatchObject({
    code: "INVALID_SESSION",
  });
});
test("auth runtime cannot read contact data or signing keys and sees no personal email in token lookup", async () => {
  const f = await fixture();
  await signing(f);
  for (const table of [
    "contacts",
    "site_identity_keys",
    "visitor_email_links",
    "identity_nonces",
  ]) {
    await expect(auth.query(`SELECT * FROM ${table}`)).rejects.toMatchObject({
      code: "42501",
    });
  }
  const columns = (
    await root.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name='auth_visitor_email_links'",
    )
  ).rows.map((x) => x.column_name);
  expect(columns).not.toContain("email");
  expect(columns).not.toContain("encrypted_secret");
});
test("disabled mail capability reports EMAIL_UNAVAILABLE without storing a deliverable token", async () => {
  const f = await fixture();
  const { EmailLinksService } = await import(
    "../../packages/domain/src/identity/email-links.js"
  );
  await expect(
    new EmailLinksService(pool, auth, config).requestEmailLink(
      f.visitor,
      "person@example.test",
    ),
  ).rejects.toMatchObject({ status: 503, code: "EMAIL_UNAVAILABLE" });
  expect(
    Number(
      (
        await root.query(
          "SELECT count(*) FROM visitor_email_links WHERE visitor_id=$1",
          [f.visitor.visitorId],
        )
      ).rows[0].count,
    ),
  ).toBe(0);
});
test("continuation session includes only tenant-bound public site key and the trusted landing parent origin", async () => {
  const f = await fixture();
  const { EmailLinksService } = await import(
    "../../packages/domain/src/identity/email-links.js"
  );
  let token = "";
  const links = new EmailLinksService(pool, auth, config, {
    send: async (message) => {
      token = new URL(message.url).hash.slice(1);
    },
  });
  await links.requestEmailLink(f.visitor, "person@example.test");
  const session = await links.exchangeEmailLink(token);
  expect(session).toMatchObject({
    public_key: f.site.public_key,
    parent_origin: new URL(config.widgetUrl).origin,
  });
});
test("already authenticated visitor actors are denied after site disable or workspace deletion barrier", async () => {
  const { ContactsService } = await import(
    "../../packages/domain/src/identity/contacts.js"
  );
  for (const barrier of ["site", "workspace"]) {
    const f = await fixture();
    if (barrier === "site")
      await root.query("UPDATE sites SET state='disabled'WHERE id=$1", [
        f.site.id,
      ]);
    else
      await root.query(
        "UPDATE workspaces SET lifecycle='deleting'WHERE id=$1",
        [f.actor.workspaceId],
      );
    await expect(
      new ContactsService(pool).getVisitorContact(f.visitor),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
});
test("member contact reads and edits honor the workspace deletion barrier even for a cached member actor", async () => {
  const f = await fixture();
  const { ContactsService } = await import(
    "../../packages/domain/src/identity/contacts.js"
  );
  const contacts = new ContactsService(pool);
  const contact = await contacts.getVisitorContact(f.visitor);
  await root.query("UPDATE workspaces SET lifecycle='deleting'WHERE id=$1", [
    f.actor.workspaceId,
  ]);
  await expect(contacts.list(f.actor)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(
    contacts.updateMemberContact(f.actor, contact.id, {
      display_name: "changed",
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});
test("identify prunes expired nonces within its site while retaining unexpired replay protection", async () => {
  const f = await fixture(),
    key = await signing(f);
  await root.query(
    "INSERT INTO identity_nonces(workspace_id,site_id,nonce_hash,expires_at)VALUES($1,$2,$3,now()-interval'1 second')",
    [f.actor.workspaceId, f.site.id, "old-nonce"],
  );
  await visitors.identifyVisitor(
    f.visitor,
    assertion(f.site, key.secret, "customer"),
  );
  const rows = (
    await root.query(
      "SELECT nonce_hash FROM identity_nonces WHERE site_id=$1",
      [f.site.id],
    )
  ).rows;
  expect(rows).toHaveLength(1);
  expect(rows[0].nonce_hash).not.toBe("old-nonce");
});
test("authenticated contact GET permits absent browser Origin while mutations require the trusted widget Origin", async () => {
  const f = await fixture();
  const { registerVisitorIdentity } = await import(
    "../../apps/api/src/routes/visitor-identity.js"
  );
  const app = Fastify({ logger: false });
  app.setErrorHandler((err, _, reply) => {
    const e = err as DomainError;
    return reply.code(e.status ?? 500).send({ code: e.code });
  });
  await registerVisitorIdentity(
    app,
    config,
    createAuth(auth, config),
    auth,
    pool,
  );
  try {
    const headers = { authorization: `Bearer ${f.session.token}` };
    expect(
      (await app.inject({ url: "/api/v1/widget/contact", headers })).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          url: "/api/v1/widget/contact",
          headers: { ...headers, origin: "https://evil.example" },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: "/api/v1/widget/contact",
          headers,
          payload: { display_name: "changed" },
        })
      ).statusCode,
    ).toBe(403);
  } finally {
    await app.close();
  }
});

test("concurrent reset and identify avoid a foreign-key lock deadlock", async () => {
  const f = await fixture(),
    key = await signing(f),
    holder = await root.connect();
  const racePool = new Pool({
    connectionString: config.tenantUrl + "?application_name=osc-identity-race",
    max: 2,
  });
  const service = new VisitorService(racePool, auth, config);
  const waitLocks = async (n: number) => {
    for (let i = 0; i < 100; i++) {
      const count = Number(
        (
          await root.query(
            "SELECT count(*)FROM pg_stat_activity WHERE application_name='osc-identity-race'AND wait_event_type='Lock'",
          )
        ).rows[0].count,
      );
      if (count >= n) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("Expected identity lock barrier");
  };
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM visitors WHERE id=$1 FOR UPDATE", [
      f.visitor.visitorId,
    ]);
    const resetting = service.resetVisitor(f.visitor).then(
      (value) => ({ value, error: undefined as any }),
      (error) => ({ value: undefined, error }),
    );
    await waitLocks(1);
    const identifying = service
      .identifyVisitor(f.visitor, assertion(f.site, key.secret, "lock-race"))
      .then(
        (value) => ({ value, error: undefined as any }),
        (error) => ({ value: undefined, error }),
      );
    await waitLocks(2);
    await holder.query("ROLLBACK");
    const [reset, identity] = await Promise.all([resetting, identifying]);
    expect(reset.error).toBeUndefined();
    expect(reset.value?.token).toBeTruthy();
    expect(identity.error?.code).toBe("INVALID_SESSION");
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
    await racePool.end();
  }
});

test("concurrent reset and member receipt avoid the site foreign-key deadlock", async () => {
  const f = await fixture();
  const conversation = await new ConversationsService(pool).createConversation(
    f.visitor,
    {
      first_message: {
        client_message_id: randomUUID(),
        body: "open",
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  const holder = await root.connect();
  const racePool = new Pool({
    connectionString:
      config.tenantUrl + "?application_name=osc-reset-receipt-race",
    max: 2,
  });
  const service = new VisitorService(racePool, auth, config);
  const chat = new ConversationsService(racePool);
  const pending: Promise<unknown>[] = [];
  const waitLocks = async (n: number) => {
    for (let i = 0; i < 100; i++) {
      const count = Number(
        (
          await root.query(
            "SELECT count(*)FROM pg_stat_activity WHERE application_name='osc-reset-receipt-race'AND wait_event_type='Lock'",
          )
        ).rows[0].count,
      );
      if (count >= n) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("Expected reset/receipt lock barrier");
  };
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM visitors WHERE id=$1 FOR UPDATE", [
      f.visitor.visitorId,
    ]);
    const resetting = service.resetVisitor(f.visitor).then(
      (value) => ({ value, error: undefined as any }),
      (error) => ({ value: undefined, error }),
    );
    pending.push(resetting);
    await waitLocks(1);
    const receipt = chat
      .updateReceipts(f.actor, conversation.conversation.id, {
        delivered_seq: "1",
        read_seq: "1",
      })
      .then(
        (value) => ({ value, error: undefined as any }),
        (error) => ({ value: undefined, error }),
      );
    pending.push(receipt);
    await waitLocks(2);
    await holder.query("ROLLBACK");
    const [reset, peer] = await Promise.all([resetting, receipt]);
    expect(reset.error).toBeUndefined();
    expect(reset.value?.token).toBeTruthy();
    expect(peer.error).toBeUndefined();
    expect(
      (
        await root.query(
          "SELECT delivered_seq,read_seq FROM read_positions WHERE conversation_id=$1 AND reader_kind='member'",
          [conversation.conversation.id],
        )
      ).rows[0],
    ).toMatchObject({ delivered_seq: "1", read_seq: "1" });
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
    await Promise.allSettled(pending);
    await racePool.end();
  }
});

async function siteRowCounts(siteId: string) {
  const count = async (table: "visitors" | "visitor_sessions" | "contacts") =>
    Number(
      (
        await root.query(`SELECT count(*) FROM ${table} WHERE site_id=$1`, [
          siteId,
        ])
      ).rows[0].count,
    );
  return {
    visitors: await count("visitors"),
    sessions: await count("visitor_sessions"),
    contacts: await count("contacts"),
  };
}

async function expectUnavailable(work: Promise<unknown>) {
  const result = await work.then(
    (value) => ({ value, error: undefined as any }),
    (error) => ({ value: undefined, error }),
  );
  expect(result.value).toBeUndefined();
  expect(result.error?.code).toBe("SITE_UNAVAILABLE");
  return result;
}

/** Real auth read, then pause before withTenant so the row can go stale. */
async function gateLookup(service: VisitorService) {
  let markLookupDone: () => void = () => {};
  const lookupDone = new Promise<void>((resolve) => {
    markLookupDone = resolve;
  });
  let releaseLookup: () => void = () => {};
  const release = new Promise<void>((resolve) => {
    releaseLookup = resolve;
  });
  const original = service.lookupSite.bind(service);
  const spy = vi
    .spyOn(service, "lookupSite")
    .mockImplementation(async (key: string, value: string) => {
      const row = await original(key, value);
      markLookupDone();
      await release;
      return row;
    });
  return {
    spy,
    releaseLookup,
    waitUntilLookup() {
      return Promise.race([
        lookupDone,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("auth lookup gate not reached")),
            5000,
          ),
        ),
      ]);
    },
  };
}

test("createSession drops a stale auth lookup after the workspace leaves active", async () => {
  const f = await fixture();
  const origin = "http://localhost:4000";
  const before = await siteRowCounts(f.site.id);
  const gate = await gateLookup(visitors);
  const pending = visitors.createSession(f.site.public_key, origin).then(
    (value) => ({ value, error: undefined as any }),
    (error) => ({ value: undefined, error }),
  );
  try {
    await gate.waitUntilLookup();
    await root.query("UPDATE workspaces SET lifecycle='deleting' WHERE id=$1", [
      f.actor.workspaceId,
    ]);
    gate.releaseLookup();
    const result = await pending;
    expect(result.value).toBeUndefined();
    expect(result.error?.code).toBe("SITE_UNAVAILABLE");
    expect(await siteRowCounts(f.site.id)).toEqual(before);
  } finally {
    gate.releaseLookup();
    await pending;
    gate.spy.mockRestore();
    await root.query("UPDATE workspaces SET lifecycle='active' WHERE id=$1", [
      f.actor.workspaceId,
    ]);
  }
});

test("createSession drops a stale auth lookup after the site leaves active", async () => {
  const f = await fixture();
  const origin = "http://localhost:4000";
  const before = await siteRowCounts(f.site.id);
  const gate = await gateLookup(visitors);
  const pending = visitors.createSession(f.site.public_key, origin).then(
    (value) => ({ value, error: undefined as any }),
    (error) => ({ value: undefined, error }),
  );
  try {
    await gate.waitUntilLookup();
    await root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
      f.site.id,
    ]);
    gate.releaseLookup();
    const result = await pending;
    expect(result.value).toBeUndefined();
    expect(result.error?.code).toBe("SITE_UNAVAILABLE");
    expect(await siteRowCounts(f.site.id)).toEqual(before);
  } finally {
    gate.releaseLookup();
    await pending;
    gate.spy.mockRestore();
    await root.query("UPDATE sites SET state='active' WHERE id=$1", [
      f.site.id,
    ]);
  }
});

test("createSession drops a stale auth lookup after a saas origin loses verification", async () => {
  const f = await fixture();
  const origin = "http://localhost:4000";
  const before = await siteRowCounts(f.site.id);
  const previous = (
    await root.query(
      "SELECT verified_at FROM site_origins WHERE site_id=$1 AND origin=$2",
      [f.site.id, origin],
    )
  ).rows[0].verified_at;
  await root.query(
    "UPDATE site_origins SET verified_at=now() WHERE site_id=$1 AND origin=$2",
    [f.site.id, origin],
  );
  const saas = new VisitorService(pool, auth, { ...config, mode: "saas" });
  const gate = await gateLookup(saas);
  const pending = saas.createSession(f.site.public_key, origin).then(
    (value) => ({ value, error: undefined as any }),
    (error) => ({ value: undefined, error }),
  );
  try {
    await gate.waitUntilLookup();
    await root.query(
      "UPDATE site_origins SET verified_at=NULL WHERE site_id=$1 AND origin=$2",
      [f.site.id, origin],
    );
    gate.releaseLookup();
    const result = await pending;
    expect(result.value).toBeUndefined();
    expect(result.error?.code).toBe("SITE_UNAVAILABLE");
    expect(await siteRowCounts(f.site.id)).toEqual(before);
  } finally {
    gate.releaseLookup();
    await pending;
    gate.spy.mockRestore();
    await root.query(
      "UPDATE site_origins SET verified_at=$3 WHERE site_id=$1 AND origin=$2",
      [f.site.id, origin, previous],
    );
  }
});

test("createSession writes nothing while the workspace lifecycle is not active", async () => {
  const f = await fixture();
  const origin = "http://localhost:4000";
  const before = await siteRowCounts(f.site.id);
  try {
    for (const lifecycle of ["importing", "deleting", "deleted"] as const) {
      await root.query("UPDATE workspaces SET lifecycle=$2 WHERE id=$1", [
        f.actor.workspaceId,
        lifecycle,
      ]);
      await expectUnavailable(
        visitors.createSession(f.site.public_key, origin),
      );
      expect(await siteRowCounts(f.site.id)).toEqual(before);
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.workspace_id', $1, true)", [
        f.actor.workspaceId,
      ]);
      expect(
        Number(
          (
            await client.query(
              "SELECT count(*) FROM visitors WHERE site_id=$1",
              [f.site.id],
            )
          ).rows[0].count,
        ),
      ).toBe(before.visitors);
      expect(
        Number(
          (
            await client.query(
              "SELECT count(*) FROM visitors WHERE workspace_id<>$1",
              [f.actor.workspaceId],
            )
          ).rows[0].count,
        ),
      ).toBe(0);
      await client.query("SELECT set_config('app.workspace_id', $1, true)", [
        randomUUID(),
      ]);
      for (const table of ["visitors", "visitor_sessions", "contacts"]) {
        expect(
          Number(
            (
              await client.query(
                `SELECT count(*) FROM ${table} WHERE site_id=$1`,
                [f.site.id],
              )
            ).rows[0].count,
          ),
        ).toBe(0);
      }
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  } finally {
    await root.query("UPDATE workspaces SET lifecycle='active' WHERE id=$1", [
      f.actor.workspaceId,
    ]);
  }
  const created = await visitors.createSession(f.site.public_key, origin);
  expect(Object.keys(created).sort()).toEqual([
    "expires_at",
    "locale",
    "token",
  ]);
  expect(created.locale).toBe("en");
  expect(created.token.split(".")).toHaveLength(1);
  expect(created.expires_at).toBeTruthy();
});

test("self-hosted createSession still accepts an unverified origin", async () => {
  const f = await fixture();
  const origin = "http://localhost:4000";
  const previous = (
    await root.query(
      "SELECT verified_at FROM site_origins WHERE site_id=$1 AND origin=$2",
      [f.site.id, origin],
    )
  ).rows[0].verified_at;
  const before = await siteRowCounts(f.site.id);
  await root.query(
    "UPDATE site_origins SET verified_at=NULL WHERE site_id=$1 AND origin=$2",
    [f.site.id, origin],
  );
  try {
    const hosted = new VisitorService(pool, auth, {
      ...config,
      mode: "selfhosted",
    });
    const created = await hosted.createSession(f.site.public_key, origin);
    expect(created.locale).toBe("en");
    expect(created.token.split(".")).toHaveLength(1);
    expect((await siteRowCounts(f.site.id)).visitors).toBe(before.visitors + 1);
  } finally {
    await root.query(
      "UPDATE site_origins SET verified_at=$3 WHERE site_id=$1 AND origin=$2",
      [f.site.id, origin, previous],
    );
  }
});
