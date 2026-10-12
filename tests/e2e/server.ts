import { createServer } from "node:http";
import { randomUUID, createHmac } from "node:crypto";
import { Pool } from "pg";
import { buildApp } from "../../apps/api/src/app.js";
import { renewSetupToken } from "../../apps/api/src/cli/setup.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { KnowledgeService } from "../../packages/domain/src/knowledge/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { canonicalAssertion } from "../../packages/domain/src/identity/assertions.js";
import { AIService } from "../../packages/domain/src/ai/service.js";
import type { AIProvider } from "../../packages/domain/src/ports/ai-provider.js";
import { WebhooksService } from "../../packages/domain/src/integrations/webhooks.js";
import type { WebhookPort } from "../../packages/domain/src/ports/webhooks.js";
import { startAttachmentWorker } from "../../apps/worker/src/handlers/attachments.js";
import { createStorage } from "../../apps/api/src/storage.js";
import { mkdtemp, chmod, rm } from "node:fs/promises";
process.env.TMPDIR = "/var/tmp";
const database = attachmentDatabase();
const c = {
  ...database.config,
  publicUrl: "http://localhost:6432",
  widgetUrl: "http://localhost:6432",
  port: 6432,
  storagePath: await mkdtemp("/var/tmp/osc-browser-files-"),
};
await chmod(c.storagePath, 0o700);
await database.start();
const owner = await memberFixture("owner", undefined, c),
  pool = new Pool({ connectionString: c.tenantUrl });
await database.root.query(
  "INSERT INTO installation(id,claim,owner_id,workspace_id)VALUES(1,$1,$2,$3)",
  [randomUUID(), owner.actor.userId, owner.actor.workspaceId],
);
const site = await new WorkspacesService(pool).createSite(owner.actor, {
  name: "Browser test",
  origin: "http://localhost:6433",
});
const providers = new Map<string, AIProvider>([
  [
    "codex",
    {
      identity: () => ({
        provider: "codex",
        model: "browser-fixture-v1",
        prompt: "fixture-v1",
        retrieval: "fts-v1",
        chunking: "bytes-v1",
      }),
      async generate(input) {
        if (JSON.stringify(input).includes("PRIVATE_PURPOSE_BROWSER"))
          throw new Error("Private note reached the provider fixture");
        if (input.purpose && input.purpose !== "draft")
          return {
            answer: {
              rephrase: "Rephrased public text.",
              translate: "Перевод публичного текста.",
              summary: "Private conversation summary.",
            }[input.purpose],
            citation_ids: [],
            handoff: false,
          };
        if (input.question.startsWith("Fixture unknown accounting "))
          throw new Error("synthetic outcome unknown");
        return input.sources.length
          ? {
              answer: "Support is available Monday–Friday, 09:00–17:00 UTC.",
              citation_ids: [input.sources[0]!.id],
              handoff: false,
            }
          : {
              answer: "A team member will help you.",
              citation_ids: [],
              handoff: true,
            };
      },
    },
  ],
]);
await new KnowledgeService(pool).save(owner.actor, site.id, {
  title: "Support hours",
  body: "Support hours are Monday–Friday, 09:00–17:00 UTC.",
  published: true,
});
await new AIService(pool, providers).configure(owner.actor, site.id, {
  enabled: true,
  provider: "codex",
  call_limit: 1000,
});
const authPool = new Pool({ connectionString: c.authUrl });
const secondWorkspace = (
  await authPool.query("SELECT create_workspace($1,$2,$3)AS id", [
    owner.actor.userId,
    "Second browser workspace",
    "selfhosted",
  ])
).rows[0].id as string;
const identityKey = await new VisitorService(
  pool,
  authPool,
  c,
).rotateIdentityKey(owner.actor, site.id);
await authPool.end();
await pool.end();
const root = new Pool({ connectionString: c.migrationUrl });
await root.query(
  "INSERT INTO installation(id,claim,owner_id,workspace_id)VALUES(1,$1,$2,$3)ON CONFLICT DO NOTHING",
  [randomUUID(), owner.actor.userId, owner.actor.workspaceId],
);
await root.end();
const mailbox: { url: string; purpose: string }[] = [];
const webhookPort: WebhookPort = {
  async validate() {},
  async post(input) {
    if (!(await input.preSend())) return { status: "suppressed" };
    return { status: "permanent", code: "REJECTED" };
  },
};
const app = await buildApp(
  c,
  providers,
  {
    async send(message) {
      mailbox.push({ url: message.url, purpose: message.purpose });
    },
  },
  { webhookPort },
);
await app.listen({ port: 6432, host: "127.0.0.1" });
const attachmentTenant = new Pool({ connectionString: c.tenantUrl, max: 4 }),
  attachmentJobs = new Pool({ connectionString: c.jobUrl, max: 2 });
const attachmentWorker = startAttachmentWorker(
  attachmentTenant,
  attachmentJobs,
  createStorage(c),
);
// The single-worker browser suite shares this disposable Owner. Retire only
// their prior active assignments at the next scenario's explicit fixture read.
const conversations = new ConversationsService(attachmentTenant);
async function retirePreviousOwnerAssignments() {
  const previous = await withTenant(
    attachmentTenant,
    owner.actor.workspaceId,
    async (tx) =>
      (
        await tx.query<{ id: string }>(
          "SELECT id FROM conversations WHERE workspace_id=$1 AND assignee_id=$2 AND status IN('open','pending') ORDER BY id LIMIT 6",
          [owner.actor.workspaceId, owner.actor.membershipId],
        )
      ).rows,
  );
  if (previous.length > 5) throw new Error("Fixture Owner capacity exceeded");
  for (const { id } of previous) {
    const current = await conversations.getConversation(owner.actor, id);
    if (
      current.assignee_id === owner.actor.membershipId &&
      ["open", "pending"].includes(current.status)
    )
      await conversations.status(owner.actor, id, "resolved", current.version);
  }
}
const website = createServer((req, res) => {
  if (
    req.method === "POST" &&
    new URL(req.url ?? "/", "http://localhost:6433").pathname ===
      "/integration-test/dead"
  ) {
    void (async () => {
      const endpointId = new URL(
        req.url ?? "/",
        "http://localhost:6433",
      ).searchParams.get("endpoint_id");
      if (!endpointId || !/^[a-f0-9-]{36}$/.test(endpointId))
        throw new Error("Missing fixture endpoint");
      const visitors = new VisitorService(attachmentTenant, database.auth, c);
      const session = await visitors.createSession(
        site.public_key,
        "http://localhost:6433",
      );
      const actor = await visitors.authenticate(session.token);
      const created = await conversations.createConversation(
        actor,
        {
          first_message: {
            client_message_id: randomUUID(),
            body: "Public webhook fixture",
            attachment_ids: [],
          },
        },
        randomUUID(),
      );
      const hooks = new WebhooksService(attachmentTenant, webhookPort, c);
      let deliveryId: string | undefined;
      let ticks = 0;
      try {
        // A production tick admits only two claims. Earlier browser scenarios
        // leave real due work behind; wait for this exact delivery, not any DLQ.
        const deadline = performance.now() + 10000;
        for (let attempt = 0; attempt < 500; attempt++) {
          ticks++;
          await hooks.tick(attachmentJobs);
          deliveryId = await withTenant(
            attachmentTenant,
            owner.actor.workspaceId,
            async (tx) =>
              (
                await tx.query<{ id: string }>(
                  "SELECT d.id FROM webhook_deliveries d JOIN webhook_events w ON w.workspace_id=d.workspace_id AND w.id=d.event_id JOIN conversation_events e ON e.workspace_id=w.workspace_id AND e.id=w.canonical_event_id WHERE e.conversation_id=$1 AND d.endpoint_id=$2 AND w.event_type='conversation.created' AND d.state='dead' LIMIT 1",
                  [created.conversation.id, endpointId],
                )
              ).rows[0]?.id,
          );
          if (deliveryId) break;
          if (performance.now() >= deadline) break;
        }
        if (!deliveryId) {
          const diagnostic = await withTenant(
            attachmentTenant,
            owner.actor.workspaceId,
            async (tx) => ({
              states: (
                await tx.query(
                  "SELECT state,count(*) AS n FROM webhook_deliveries GROUP BY state ORDER BY state",
                )
              ).rows,
              target: (
                await tx.query(
                  "SELECT d.state,d.attempts,d.lease_until>clock_timestamp() AS leased,d.due_at<=clock_timestamp() AS due FROM webhook_deliveries d JOIN webhook_events w ON w.workspace_id=d.workspace_id AND w.id=d.event_id JOIN conversation_events e ON e.workspace_id=w.workspace_id AND e.id=w.canonical_event_id WHERE e.conversation_id=$1 AND d.endpoint_id=$2",
                  [created.conversation.id, endpointId],
                )
              ).rows,
              canonical: (
                await tx.query(
                  "SELECT e.type,e.schema_version,e.public_seq,e.seq,m.sender_kind,m.visibility,o.id IS NOT NULL AS outbox,v.deleted_at IS NULL AS visitor_live,v.blocked_at IS NULL AS unblocked,s.state AS site_state FROM conversation_events e LEFT JOIN messages m ON m.workspace_id=e.workspace_id AND m.conversation_id=e.conversation_id AND m.seq=e.seq LEFT JOIN outbox_events o ON o.workspace_id=e.workspace_id AND o.id=e.id JOIN conversations c ON c.workspace_id=e.workspace_id AND c.id=e.conversation_id JOIN visitors v ON v.workspace_id=c.workspace_id AND v.id=c.visitor_id JOIN sites s ON s.workspace_id=c.workspace_id AND s.id=c.site_id WHERE e.conversation_id=$1 ORDER BY e.seq LIMIT 5",
                  [created.conversation.id],
                )
              ).rows,
            }),
          );
          throw new Error(
            `Fixture delivery did not reach DLQ: ${JSON.stringify({ ticks, ...diagnostic })}`,
          );
        }
      } finally {
        await hooks.stop();
      }
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          conversation_id: created.conversation.id,
          delivery_id: deliveryId,
        }),
      );
    })().catch((error) => {
      res.statusCode = 500;
      res.end(
        error instanceof Error ? error.message : "Integration fixture failed",
      );
    });
    return;
  }
  if (
    req.method === "POST" &&
    ["/security-test/selfhosted", "/security-test/saas"].includes(req.url ?? "")
  ) {
    void (async () => {
      const fresh = await memberFixture("owner", undefined, c);
      if (req.url === "/security-test/saas")
        await database.root.query(
          "UPDATE workspaces SET mode='saas' WHERE id=$1",
          [fresh.actor.workspaceId],
        );
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          email: fresh.email,
          password: fresh.password,
          workspace: fresh.actor.workspaceId,
        }),
      );
    })().catch(() => {
      res.statusCode = 500;
      res.end("Security fixture failed");
    });
    return;
  }
  if (req.method === "POST" && req.url === "/governance-test/fixture") {
    void (async () => {
      const fresh = await memberFixture("owner", undefined, c);
      const target = await memberFixture("agent", fresh.actor.workspaceId, c);
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          owner: { email: fresh.email, password: fresh.password },
          target: {
            email: target.email,
            password: target.password,
            membership_id: target.actor.membershipId,
          },
          workspace: fresh.actor.workspaceId,
        }),
      );
    })().catch(() => {
      res.statusCode = 500;
      res.end("Governance fixture failed");
    });
    return;
  }
  const requestedSite =
    /^\/site\/([a-f0-9]{48})$/.exec(
      new URL(req.url ?? "/", "http://localhost:6433").pathname,
    )?.[1] ?? site.public_key;
  if (
    req.method === "POST" &&
    ["/setup-test/reset", "/setup-test/expire", "/setup-test/restore"].includes(
      req.url ?? "",
    )
  ) {
    void (async () => {
      await database.root.query("DELETE FROM installation WHERE id=1");
      if (req.url === "/setup-test/restore") {
        await database.root.query(
          "INSERT INTO installation(id,claim,owner_id,workspace_id)VALUES(1,$1,$2,$3)",
          [randomUUID(), owner.actor.userId, owner.actor.workspaceId],
        );
      } else {
        await renewSetupToken(database.auth, c.setupToken);
        if (req.url === "/setup-test/expire")
          await database.root.query(
            "UPDATE setup_bootstrap SET expires_at=now()-interval '1 second' WHERE id=1",
          );
      }
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          ok: true,
          setup_token:
            req.url === "/setup-test/reset" ? c.setupToken : undefined,
        }),
      );
    })().catch(() => {
      res.statusCode = 500;
      res.end("Fixture failed");
    });
    return;
  }
  res.setHeader(
    "Content-Type",
    req.url === "/fixture" ? "application/json" : "text/html; charset=utf-8",
  );
  res.setHeader("Cache-Control", "no-store");
  if (req.url === "/assertion") {
    const value = {
      site_key: site.public_key,
      external_user_id: `browser-user-${randomUUID()}`,
      exp: Math.floor(Date.now() / 1000) + 120,
      nonce: randomUUID(),
    };
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        ...value,
        signature: createHmac("sha256", identityKey.secret)
          .update(canonicalAssertion(value))
          .digest("hex"),
      }),
    );
    return;
  }
  if (req.url === "/mailbox") {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(mailbox));
    return;
  }
  if (req.url === "/fixture") {
    void retirePreviousOwnerAssignments()
      .then(() =>
        res.end(
          JSON.stringify({
            email: owner.email,
            password: owner.password,
            workspace: owner.actor.workspaceId,
            second_workspace: secondWorkspace,
            site: site.id,
          }),
        ),
      )
      .catch(() => {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: "Fixture cleanup failed" }));
      });
    return;
  }
  res.end(
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>Widget test website</title><body><h1>Example website</h1><p>A real visitor page.</p><script src="${c.publicUrl}/widget/loader.js" data-site="${requestedSite}" defer></script></body></html>`,
  );
});
website.listen(6433, "127.0.0.1");
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, async () => {
    website.close();
    await app.close();
    await attachmentWorker.stop();
    await attachmentTenant.end();
    await attachmentJobs.end();
    await database.stop();
    await rm(c.storagePath, { recursive: true, force: true });
    process.exit(0);
  });
