import { createServer } from "node:http";
import { randomUUID, createHmac } from "node:crypto";
import { Pool } from "pg";
import { buildApp } from "../../apps/api/src/app.js";
import { renewSetupToken } from "../../apps/api/src/cli/setup.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { KnowledgeService } from "../../packages/domain/src/knowledge/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { canonicalAssertion } from "../../packages/domain/src/identity/assertions.js";
import { AIService } from "../../packages/domain/src/ai/service.js";
import type { AIProvider } from "../../packages/domain/src/ports/ai-provider.js";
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
const app = await buildApp(c, providers, {
  async send(message) {
    mailbox.push({ url: message.url, purpose: message.purpose });
  },
});
await app.listen({ port: 6432, host: "127.0.0.1" });
const attachmentTenant = new Pool({ connectionString: c.tenantUrl, max: 4 }),
  attachmentJobs = new Pool({ connectionString: c.jobUrl, max: 2 });
const attachmentWorker = startAttachmentWorker(
  attachmentTenant,
  attachmentJobs,
  createStorage(c),
);
const website = createServer((req, res) => {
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
  res.end(
    req.url === "/fixture"
      ? JSON.stringify({
          email: owner.email,
          password: owner.password,
          workspace: owner.actor.workspaceId,
          second_workspace: secondWorkspace,
          site: site.id,
        })
      : `<!doctype html><html lang="en"><meta charset="utf-8"><title>Widget test website</title><body><h1>Example website</h1><p>A real visitor page.</p><script src="${c.publicUrl}/widget/loader.js" data-site="${requestedSite}" defer></script></body></html>`,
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
