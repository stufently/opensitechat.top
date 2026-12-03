import { startTLSMailbox } from "../fixtures/smtp-mailbox.js";
import {
  startPortabilityBrowserAuthority,
  createPortabilityBrowserFixture,
  inspectPortabilityBrowserFixture,
} from "./portability-fixture.js";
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
import { startPrivacyWorker } from "../../apps/worker/src/handlers/privacy.js";
import { startPortabilityWorker } from "../../apps/worker/src/handlers/portability.js";
import { createPortabilityRuntime } from "../../apps/api/src/portability-runtime.js";
import { createTransferRuntime } from "../../apps/api/src/transfer-runtime.js";
import { enrollLocalTransferGateLedger } from "../../packages/adapters/src/portability/transfer/gate-ledger.js";
import { createPrivacyRuntime } from "../../apps/api/src/privacy-runtime.js";
import { enrollLocalTombstoneStore } from "../../packages/adapters/src/privacy/tombstones.js";
import { createStorage } from "../../apps/api/src/storage.js";
import { mkdtemp, chmod, rm, writeFile } from "node:fs/promises";
process.env.TMPDIR = "/var/tmp";
process.umask(0o077);
const closedPools = new WeakMap<Pool, Promise<void>>();
function closePool(pool: Pool) {
  const previous = closedPools.get(pool);
  if (previous) return previous;
  const closing = pool.end();
  closedPools.set(pool, closing);
  return closing;
}
const cleanupTasks: Array<() => Promise<unknown>> = [];
const privateDirectories: string[] = [];
const ownedDatabaseNames: string[] = [];
let cleaning: Promise<void> | undefined;
async function resourceJournal(phase: "starting" | "ready" | "closed") {
  if (process.env.OSC_BROWSER_RESOURCE_JOURNAL)
    await writeFile(
      process.env.OSC_BROWSER_RESOURCE_JOURNAL,
      JSON.stringify({
        phase,
        databases: ownedDatabaseNames,
        directories: privateDirectories,
      }),
      { mode: 0o600 },
    );
}
async function privateDirectory(prefix: string) {
  const directory = await mkdtemp(prefix);
  privateDirectories.push(directory);
  await chmod(directory, 0o700);
  await resourceJournal("starting");
  return directory;
}
function cleanup() {
  if (cleaning) return cleaning;
  cleaning = (async () => {
    const failures: unknown[] = [];
    for (const close of cleanupTasks) {
      try {
        await close();
      } catch (error) {
        failures.push(error);
      }
    }
    for (const directory of privateDirectories) {
      try {
        await rm(directory, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
    }
    await resourceJournal("closed");
    if (failures.length) throw new Error("BROWSER_FIXTURE_CLEANUP_FAILED");
  })();
  return cleaning;
}
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => {
    void cleanup().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
for (const event of ["uncaughtException", "unhandledRejection"] as const)
  process.once(event, () => {
    console.error("Browser fixture startup or runtime failed");
    void cleanup().finally(() => process.exit(1));
  });
const database = attachmentDatabase();
ownedDatabaseNames.push(
  new URL(database.config.migrationUrl).pathname.slice(1),
);
cleanupTasks.unshift(() => database.stop());
await resourceJournal("starting");
const storagePath = await privateDirectory("/var/tmp/osc-browser-files-");
const privacyJournalDirectory = await privateDirectory(
  "/var/tmp/osc-test-privacy-journal-",
);
const privacyJournalMirror = await privateDirectory(
  "/var/tmp/osc-test-privacy-mirror-",
);
await chmod(storagePath, 0o700);
await chmod(privacyJournalDirectory, 0o700);
await chmod(privacyJournalMirror, 0o700);
const portabilityRoot = await privateDirectory("/var/tmp/osc-browser-spool-");
const portabilitySpool = `${portabilityRoot}/spool`;
const transferDirectory = await privateDirectory("/var/tmp/osc-browser-gates-");
const transferMirror = await privateDirectory(
  "/var/tmp/osc-browser-gates-mirror-",
);
const privacyOriginId = randomUUID();
const transferCoverage = await enrollLocalTransferGateLedger({
  directory: transferDirectory,
  backupDirectory: transferMirror,
  originId: privacyOriginId,
  retainedFrom: "2020-01-01T00:00:00.000Z",
});
const privacyCoverage = await enrollLocalTombstoneStore({
  directory: privacyJournalDirectory,
  backupDirectory: privacyJournalMirror,
  originId: privacyOriginId,
  retainedFrom: "2020-01-01T00:00:00.000Z",
});
const c = {
  ...database.config,
  publicUrl: "http://localhost:6432",
  widgetUrl: "http://localhost:6432",
  port: 6432,
  storagePath,
  portability: { spoolPath: portabilitySpool },
  transferJournal: {
    directory: transferDirectory,
    backupDirectory: transferMirror,
    originId: privacyOriginId,
    ledgerId: transferCoverage.ledger_id,
    requiredFrom: transferCoverage.retained_from,
  },
  privacyJournal: {
    directory: privacyJournalDirectory,
    backupDirectory: privacyJournalMirror,
    originId: privacyCoverage.origin_id,
    ledgerId: privacyCoverage.ledger_id,
    requiredFrom: privacyCoverage.retained_from,
  },
  runtimeOriginId: privacyCoverage.origin_id,
};
await database.start();
if (process.env.OSC_BROWSER_FAIL_STARTUP === "database")
  throw new Error("SYNTHETIC_STARTUP_FAILURE");
const owner = await memberFixture("owner", undefined, c),
  pool = new Pool({ connectionString: c.tenantUrl });
cleanupTasks.unshift(() => closePool(pool));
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
cleanupTasks.unshift(() => closePool(authPool));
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
await closePool(authPool);
await closePool(pool);
const root = new Pool({ connectionString: c.migrationUrl });
cleanupTasks.unshift(() => closePool(root));
await root.query(
  "INSERT INTO installation(id,claim,owner_id,workspace_id)VALUES(1,$1,$2,$3)ON CONFLICT DO NOTHING",
  [randomUUID(), owner.actor.userId, owner.actor.workspaceId],
);
await closePool(root);
const mailbox: { url: string; purpose: string }[] = [];
const webhookPort: WebhookPort = {
  async validate() {},
  async post(input) {
    if (!(await input.preSend())) return { status: "suppressed" };
    return { status: "permanent", code: "REJECTED" };
  },
};
const attachmentTenant = new Pool({ connectionString: c.tenantUrl, max: 4 }),
  attachmentJobs = new Pool({ connectionString: c.jobUrl, max: 2 });
cleanupTasks.unshift(() => attachmentTenant.end());
cleanupTasks.unshift(() => attachmentJobs.end());
const privacyRuntime = await createPrivacyRuntime(
  c,
  attachmentTenant,
  attachmentJobs,
  createStorage(c),
  async () => false,
);
cleanupTasks.unshift(() => privacyRuntime.stop());
const portabilityAuth = new Pool({ connectionString: c.authUrl, max: 3 });
cleanupTasks.unshift(() => portabilityAuth.end());
const transferRuntime = await createTransferRuntime(
  c,
  attachmentTenant,
  attachmentJobs,
);
cleanupTasks.unshift(() => transferRuntime.stop());
const portabilityAuthority = await startPortabilityBrowserAuthority(
  c,
  attachmentJobs,
  portabilityAuth,
  transferRuntime,
);
cleanupTasks.unshift(() => portabilityAuthority.stop());
const portabilityRuntime = createPortabilityRuntime(
  c,
  attachmentTenant,
  attachmentJobs,
  portabilityAuth,
  createStorage(c),
  privacyRuntime,
  transferRuntime,
  { transferHttps: portabilityAuthority.https },
);
if (!portabilityRuntime) throw new Error("PORTABILITY_RUNTIME_REQUIRED");
cleanupTasks.unshift(() => portabilityRuntime.stop());
const app = await buildApp(
  c,
  providers,
  {
    async send(message) {
      mailbox.push({ url: message.url, purpose: message.purpose });
    },
  },
  { webhookPort, transferHttps: portabilityAuthority.https },
);
cleanupTasks.unshift(() => app.close());
let fixturesReady = false;
app.get("/test/fixtures-ready", async (_request, reply) => {
  return reply.code(fixturesReady ? 200 : 503).send({ ready: fixturesReady });
});
await app.listen({ port: 6432, host: "127.0.0.1" });
// Cloud and self-hosted installations must not share a database or schedulers.
const cloudDatabase = attachmentDatabase();
ownedDatabaseNames.push(
  new URL(cloudDatabase.config.migrationUrl).pathname.slice(1),
);
cleanupTasks.unshift(() => cloudDatabase.stop());
await resourceJournal("starting");
await cloudDatabase.start();
const cloudBootstrapOwner = await cloudDatabase.member();
await cloudDatabase.root.query(
  "INSERT INTO installation(id,claim,owner_id,workspace_id)VALUES(1,$1,$2,$3)",
  [
    randomUUID(),
    cloudBootstrapOwner.actor.userId,
    cloudBootstrapOwner.actor.workspaceId,
  ],
);
const cloudStorage = await privateDirectory(
  "/var/tmp/osc-browser-cloud-files-",
);
await chmod(cloudStorage, 0o700);
const cloudMailbox = await startTLSMailbox(6434);
cleanupTasks.unshift(() => cloudMailbox.stop());
let domainProofToken = "";
const cloudApp = await buildApp(
  {
    ...cloudDatabase.config,
    storagePath: cloudStorage,
    publicUrl: "http://localhost:6442",
    widgetUrl: "http://localhost:6442",
    mode: "saas",
    signup: true,
    smtpUrl: "smtps://127.0.0.1:6434",
  },
  new Map(),
  undefined,
  {
    domainProof: {
      readTxt: async () => [domainProofToken],
      readFile: async (url) => ({ text: domainProofToken, url }),
    },
  },
);
cleanupTasks.unshift(() => cloudApp.close());
cloudApp.get<{ Querystring: { email: string } }>("/test/mail", async (req) => ({
  url: cloudMailbox.verificationURL(req.query.email),
}));
cloudApp.post<{ Body: { token: string } }>(
  "/test/domain-proof",
  async (req) => {
    domainProofToken = req.body.token;
    return { ok: true };
  },
);
await cloudApp.listen({ port: 6442, host: "127.0.0.1" });

const portabilityWorker = startPortabilityWorker(
  portabilityRuntime.service,
  () => false,
);
cleanupTasks.unshift(() => portabilityWorker.stop());
if (!privacyRuntime.writerOptions)
  throw new Error("PRIVACY_WRITER_OPTIONS_REQUIRED");
const attachmentWorker = startAttachmentWorker(
  attachmentTenant,
  attachmentJobs,
  createStorage(c),
  privacyRuntime.writerOptions,
);
cleanupTasks.unshift(() => attachmentWorker.stop());
// Test-owned scheduling control. History-seeded range fixtures use retention_days=1
// so production privacy_begin_range accepts 2019/2020 cutoffs. Automatic retention
// must skip only those workspace IDs. privacy.tick still claims and purges through
// the real PrivacyWorker, PrivacyService, and RetentionService.
const controlledHistoryWorkspaces = new Set<string>();
const dueRetentionWorkspacesSql =
  "SELECT workspace_id AS id FROM due_retention_workspaces($1::int, $2::uuid[])";
const privacyJobs = new Proxy(attachmentJobs, {
  get(target, prop, receiver) {
    if (prop === "query") {
      return (text: unknown, values?: unknown[]) => {
        if (text === dueRetentionWorkspacesSql && Array.isArray(values)) {
          const args = [...values];
          const excluded = Array.isArray(args[1]) ? args[1].map(String) : [];
          for (const id of controlledHistoryWorkspaces) {
            if (!excluded.includes(id)) excluded.push(id);
          }
          args[1] = excluded;
          return attachmentJobs.query(text, args);
        }
        return attachmentJobs.query(
          text as Parameters<Pool["query"]>[0],
          values,
        );
      };
    }
    const value = Reflect.get(target, prop, receiver);
    return typeof value === "function" ? value.bind(target) : value;
  },
}) as Pool;
const privacyWorker = startPrivacyWorker(
  privacyRuntime.privacy,
  privacyRuntime.retention,
  privacyJobs,
  async () => false,
);
cleanupTasks.unshift(() => privacyWorker.stop());
// The single-worker browser suite shares this disposable Owner. Retire only
// their prior active assignments at the next scenario's explicit fixture read.
const conversations = new ConversationsService(attachmentTenant, {
  hashingKey: c.hashingKey,
});
async function retirePreviousOwnerAssignments() {
  // Scenarios share one synthetic Owner/site/IP. Reset their test-only admission
  // state at the explicit scenario boundary; limits within each scenario remain
  // enforced by the real HTTP admission service. Dedicated two-API limit tests
  // use independent databases and never call this fixture route.
  await withTenant(database.root, owner.actor.workspaceId, async (tx) => {
    await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
      owner.actor.workspaceId,
    ]);
    await tx.query("DELETE FROM abuse_attempts WHERE workspace_id=$1", [
      owner.actor.workspaceId,
    ]);
    await tx.query("DELETE FROM abuse_subjects WHERE workspace_id=$1", [
      owner.actor.workspaceId,
    ]);
  });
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
const privacyFixtureWorkspaces = new Set<string>();
const fixtureUuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function fail(
  res: import("node:http").ServerResponse,
  status: number,
  message: string,
) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ error: message }));
}
async function readBody(req: import("node:http").IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString() || "{}") as {
    workspace_id?: string;
    conversation_id?: string;
    step?: number;
  };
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
  if (req.method === "POST" && req.url === "/portability-test/fixture") {
    void createPortabilityBrowserFixture(c, database, attachmentTenant)
      .then((fixture) => {
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Cache-Control", "no-store");
        res.end(
          JSON.stringify({
            ...fixture,
            sourceUrl: portabilityAuthority.origin,
          }),
        );
      })
      .catch(() => {
        res.statusCode = 500;
        res.end("Portability fixture failed");
      });
    return;
  }
  if (req.method === "GET" && req.url?.startsWith("/portability-test/state?")) {
    const source =
      new URL(req.url, "http://localhost:6433").searchParams.get("source") ??
      "";
    void inspectPortabilityBrowserFixture(database, source)
      .then((state) => {
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Cache-Control", "no-store");
        res.end(JSON.stringify(state));
      })
      .catch(() => {
        res.statusCode = 404;
        res.end("Unknown portability fixture");
      });
    return;
  }
  if (req.method === "POST" && req.url === "/privacy-test/fixture") {
    void (async () => {
      const fresh = await memberFixture("owner", undefined, c);
      const agent = await memberFixture("agent", fresh.actor.workspaceId, c);
      const createdSite = await new WorkspacesService(
        attachmentTenant,
      ).createSite(fresh.actor, {
        name: "Privacy erasure",
        origin: "http://localhost:6433",
      });
      const visitors = new VisitorService(attachmentTenant, database.auth, c);
      const session = await visitors.createSession(
        createdSite.public_key,
        "http://localhost:6433",
      );
      const actor = await visitors.authenticate(session.token);
      const created = await conversations.createConversation(
        actor,
        {
          first_message: {
            client_message_id: randomUUID(),
            body: "Privacy fixture visitor",
            attachment_ids: [],
          },
        },
        randomUUID(),
      );
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          email: fresh.email,
          password: fresh.password,
          workspace: fresh.actor.workspaceId,
          site: createdSite.id,
          site_key: createdSite.public_key,
          visitor_id: actor.visitorId,
          conversation_id: created.conversation.id,
          agent: {
            email: agent.email,
            password: agent.password,
            membership_id: agent.actor.membershipId,
          },
        }),
      );
      privacyFixtureWorkspaces.add(fresh.actor.workspaceId);
    })().catch((error) => {
      res.statusCode = 500;
      res.end(
        error instanceof Error ? error.message : "Privacy fixture failed",
      );
    });
    return;
  }
  if (req.method === "POST" && req.url === "/privacy-test/revoke") {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as {
        membership_id?: string;
      };
      if (!body.membership_id || !/^[0-9a-f-]{36}$/i.test(body.membership_id))
        throw new Error("Missing fixture membership");
      const updated = await database.root.query(
        "UPDATE memberships SET state='suspended', available=false WHERE id=$1 AND role='agent' RETURNING id",
        [body.membership_id],
      );
      if (!updated.rows[0]) throw new Error("Agent membership was not revoked");
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    })().catch((error) => {
      res.statusCode = 500;
      res.end(error instanceof Error ? error.message : "Privacy revoke failed");
    });
    return;
  }
  if (
    req.method === "POST" &&
    (req.url === "/privacy-test/history-seed" ||
      req.url === "/privacy-test/history-range")
  ) {
    const seeding = req.url === "/privacy-test/history-seed";
    void (async () => {
      const body = await readBody(req);
      const workspaceId = body.workspace_id ?? "";
      const conversationId = body.conversation_id ?? "";
      if (
        !fixtureUuid.test(workspaceId) ||
        !fixtureUuid.test(conversationId) ||
        !privacyFixtureWorkspaces.has(workspaceId)
      ) {
        fail(res, 404, "Unknown privacy fixture");
        return;
      }
      if (seeding) {
        const client = await database.root.connect();
        let admittedHistory = false;
        try {
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.workspace_id',$1,true)", [
            workspaceId,
          ]);
          // Retention also locks the workspace before the conversation.
          await client.query(
            "UPDATE workspaces SET retention_days=1 WHERE id=$1",
            [workspaceId],
          );
          await client.query(
            "SELECT id FROM conversations WHERE id=$1 AND workspace_id=$2 FOR UPDATE",
            [conversationId, workspaceId],
          );
          const found = await client.query(
            `SELECT c.site_id, COALESCE(MAX(m.seq),0)::text AS last_seq, MIN(mem.id::text) AS membership_id
             FROM conversations c
             JOIN workspaces w ON w.id=c.workspace_id
             JOIN sites s ON s.id=c.site_id AND s.workspace_id=w.id
             JOIN memberships mem ON mem.workspace_id=w.id AND mem.role='owner' AND mem.state='active'
             LEFT JOIN messages m ON m.conversation_id=c.id AND m.workspace_id=c.workspace_id
             WHERE c.id=$1 AND c.workspace_id=$2
             GROUP BY c.site_id`,
            [conversationId, workspaceId],
          );
          const row = found.rows[0] as
            | { site_id: string; last_seq: string; membership_id: string }
            | undefined;
          if (!row) throw new Error("missing");
          if (row.last_seq !== "1") {
            await client.query("ROLLBACK");
            fail(res, 409, "History seed refused");
            return;
          }
          // Register before inserts so a tick during the seed cannot purge the
          // 2019/2020 rows. Drop the id only when this request added it and rolls back.
          if (!controlledHistoryWorkspaces.has(workspaceId)) {
            controlledHistoryWorkspaces.add(workspaceId);
            admittedHistory = true;
          }
          const ids = [randomUUID(), randomUUID(), randomUUID()];
          const inserted = await client.query(
            `INSERT INTO messages(id,workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,sender_id,visibility,body,client_message_id,created_at)
             VALUES ($1,$2,$3,$4,2,2,'agent',$5,'public','Privacy first hole',$6,'2019-01-01T00:00:00.000Z'),
                    ($7,$2,$3,$4,3,3,'agent',$5,'public','Privacy held erased text',$8,'2020-01-01T00:00:00.000Z'),
                    ($9,$2,$3,$4,4,4,'agent',$5,'public','Privacy retained after hole',$10,clock_timestamp())
             RETURNING *`,
            [
              ids[0],
              workspaceId,
              row.site_id,
              conversationId,
              row.membership_id,
              randomUUID(),
              ids[1],
              randomUUID(),
              ids[2],
              randomUUID(),
            ],
          );
          for (const message of inserted.rows) {
            await client.query(
              `INSERT INTO conversation_events(id,workspace_id,site_id,conversation_id,seq,public_seq,type,payload,created_at)
               VALUES ($1,$2,$3,$4,$5,$6,'message.created',$7,$8)`,
              [
                randomUUID(),
                workspaceId,
                row.site_id,
                conversationId,
                message.seq,
                message.public_seq,
                JSON.stringify({ message: { ...message, attachments: [] } }),
                message.created_at,
              ],
            );
          }
          await client.query(
            "UPDATE conversations SET next_seq=5, last_public_seq=4 WHERE id=$1 AND workspace_id=$2",
            [conversationId, workspaceId],
          );
          await client.query("COMMIT");
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              workspace_id: workspaceId,
              conversation_id: conversationId,
              last_seq: "4",
              messages: inserted.rows.map((message) => ({
                seq: String(message.seq),
                id: message.id,
                body: message.body,
              })),
            }),
          );
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined);
          if (admittedHistory) controlledHistoryWorkspaces.delete(workspaceId);
          const code = (error as { code?: unknown })?.code;
          const constraint = (error as { constraint?: unknown })?.constraint;
          const message = error instanceof Error ? error.message : "";
          console.error(
            JSON.stringify({
              privacy_fixture: "history-seed",
              error: /^[A-Z0-9_]{1,80}$/.test(message) ? message : undefined,
              code:
                typeof code === "string" && /^[A-Z0-9]{5}$/.test(code)
                  ? code
                  : "FIXTURE_ERROR",
              constraint:
                typeof constraint === "string" &&
                /^[a-zA-Z0-9_]{1,100}$/.test(constraint)
                  ? constraint
                  : undefined,
            }),
          );
          if (!res.headersSent)
            fail(
              res,
              error instanceof Error && error.message === "missing" ? 404 : 500,
              error instanceof Error && error.message === "missing"
                ? "Unknown privacy fixture"
                : "History seed failed",
            );
        } finally {
          client.release();
        }
        return;
      }
      const step = body.step;
      const range =
        step === 1
          ? { cutoff: "2019-02-01T00:00:00.000Z", through: "2" }
          : step === 2
            ? { cutoff: "2020-02-01T00:00:00.000Z", through: "3" }
            : undefined;
      if (!range) {
        fail(res, 400, "History range refused");
        return;
      }
      const owned = await database.root.query(
        "SELECT 1 FROM conversations c JOIN workspaces w ON w.id=c.workspace_id WHERE c.id=$1 AND c.workspace_id=$2",
        [conversationId, workspaceId],
      );
      if (!owned.rows[0]) {
        fail(res, 404, "Unknown privacy fixture");
        return;
      }
      const job = await privacyRuntime.privacy.requestRange(
        workspaceId,
        conversationId,
        range.cutoff,
        range.through,
        [],
      );
      let snapshot:
        | {
            state: string;
            visibility_epoch: number;
            history_floor: string;
            public_retention_floor: string;
            seqs: string[];
          }
        | undefined;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const current = await database.root.query(
          `SELECT j.state, c.visibility_epoch, c.retention_floor, c.public_retention_floor,
                  COALESCE((SELECT json_agg(m.seq ORDER BY m.seq) FROM messages m WHERE m.conversation_id=c.id AND m.workspace_id=c.workspace_id),'[]'::json) AS seqs
           FROM conversations c
           JOIN privacy_jobs j ON j.id=$3 AND j.workspace_id=c.workspace_id
           WHERE c.id=$1 AND c.workspace_id=$2`,
          [conversationId, workspaceId, job.id],
        );
        const row = current.rows[0] as
          | {
              state: string;
              visibility_epoch: number | string;
              retention_floor: number | string;
              public_retention_floor: number | string;
              seqs: unknown;
            }
          | undefined;
        if (!row) break;
        const seqs = Array.isArray(row.seqs)
          ? row.seqs.map((seq) => String(seq))
          : [];
        snapshot = {
          state: row.state,
          visibility_epoch: Number(row.visibility_epoch),
          history_floor: String(row.retention_floor),
          public_retention_floor: String(row.public_retention_floor),
          seqs,
        };
        if (row.state === "completed" && !seqs.includes(range.through)) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (
        snapshot?.state !== "completed" ||
        snapshot.seqs.includes(range.through)
      ) {
        fail(res, 500, "Range barrier did not finish");
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(snapshot));
    })().catch((error) => {
      const code = (error as { code?: unknown })?.code;
      const message = error instanceof Error ? error.message : "";
      console.error(
        JSON.stringify({
          privacy_fixture: "history-range",
          code:
            typeof code === "string" && /^[A-Z0-9]{5}$/.test(code)
              ? code
              : "FIXTURE_ERROR",
          error: /^[A-Z0-9_]{1,80}$/.test(message) ? message : undefined,
        }),
      );
      if (!res.headersSent) fail(res, 500, "History fixture failed");
    });
    return;
  }
  const pageUrl = new URL(req.url ?? "/", "http://localhost:6433");
  const querySite = pageUrl.searchParams.get("site");
  const requestedSite =
    (querySite && /^[a-f0-9]{48}$/.test(querySite) ? querySite : undefined) ??
    /^\/site\/([a-f0-9]{48})$/.exec(pageUrl.pathname)?.[1] ??
    site.public_key;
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
cleanupTasks.unshift(
  () => new Promise<void>((resolve) => website.close(() => resolve())),
);
await new Promise<void>((resolve, reject) => {
  website.once("error", reject);
  website.listen(6433, "127.0.0.1", resolve);
});
fixturesReady = true;
await resourceJournal("ready");
