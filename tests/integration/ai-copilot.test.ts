import { beforeAll, afterAll, test, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "../../packages/db/src/migrate.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { KnowledgeService } from "../../packages/domain/src/knowledge/service.js";
import { AIService } from "../../packages/domain/src/ai/service.js";
import type {
  GenerateInput,
  AIProvider,
} from "../../packages/domain/src/ports/ai-provider.js";
const c = testConfig(),
  pool = new Pool({ connectionString: c.tenantUrl }),
  auth = new Pool({ connectionString: c.authUrl });
beforeAll(() =>
  migrate(c.migrationUrl, [c.tenantUrl, c.authUrl, c.jobUrl, c.realtimeUrl]),
);
afterAll(() => Promise.all([pool.end(), auth.end()]));
test("disabling a site during inference suppresses the result", async () => {
  let enter!: () => void, finish!: () => void;
  const ready = new Promise<void>((resolve) => (enter = resolve));
  const f = await fixture({
    async generate(input) {
      enter();
      await new Promise<void>((resolve) => (finish = resolve));
      return {
        answer: "Must stay hidden",
        citation_ids: [input.sources[0]!.id],
        handoff: false,
      };
    },
  });
  const run = await f.ai.request(
    f.owner.actor,
    f.initial.conversation.id,
    randomUUID(),
  );
  const executing = f.ai.execute(f.owner.actor.workspaceId, run.id);
  await ready;
  const root = new Pool({ connectionString: c.migrationUrl });
  try {
    await root.query("UPDATE sites SET state='disabled'WHERE id=$1", [
      f.site.id,
    ]);
  } finally {
    await root.end();
  }
  finish();
  await executing;
  expect((await f.ai.get(f.owner.actor, run.id)).state).toBe("suppressed");
  expect((await f.ai.get(f.owner.actor, run.id)).answer).toBeNull();
});
async function fixture(provider: AIProvider, limit = 10) {
  const owner = await memberFixture();
  const site = await new WorkspacesService(pool).createSite(owner.actor, {
    name: "AI",
    origin: "http://ai.test",
  });
  const visitors = new VisitorService(pool, auth, c),
    s = await visitors.createSession(site.public_key, "http://ai.test");
  const visitor = await visitors.authenticate(s.token);
  const chat = new ConversationsService(pool);
  const initial = await chat.createConversation(
    visitor,
    {
      first_message: {
        client_message_id: randomUUID(),
        body: "What are the support hours?",
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  const kb = new KnowledgeService(pool);
  const source = await kb.save(owner.actor, site.id, {
    title: "Support hours",
    body: "Support hours are Monday to Friday, 09:00–17:00 UTC.",
    published: true,
  });
  const ai = new AIService(pool, new Map([["codex", provider]]));
  await ai.configure(owner.actor, site.id, {
    provider: "codex",
    call_limit: limit,
    enabled: true,
  });
  return { owner, site, visitor, chat, kb, source, ai, initial };
}
test("copilot uses only this site published knowledge and public history; replay makes one CLI call and stays private", async () => {
  let captured: GenerateInput | undefined,
    calls = 0;
  const f = await fixture({
    async generate(input) {
      captured = input;
      calls++;
      return {
        answer: "09:00–17:00 UTC",
        citation_ids: [input.sources[0]!.id],
        handoff: false,
      };
    },
  });
  await f.kb.save(f.owner.actor, f.site.id, {
    title: "Unpublished secret",
    body: "DO NOT SEND DRAFT",
    published: false,
  });
  await f.chat.sendMessage(f.owner.actor, f.initial.conversation.id, {
    client_message_id: randomUUID(),
    body: "DO NOT SEND PRIVATE NOTE",
    visibility: "private",
    attachment_ids: [],
    expected_version: f.initial.conversation.version,
  });
  const key = randomUUID(),
    run = await f.ai.request(f.owner.actor, f.initial.conversation.id, key);
  await f.ai.execute(f.owner.actor.workspaceId, run.id);
  await f.ai.execute(f.owner.actor.workspaceId, run.id);
  expect(calls).toBe(1);
  expect(JSON.stringify(captured)).not.toContain("DO NOT SEND");
  expect(captured!.sources).toHaveLength(1);
  const draft = await f.ai.get(f.owner.actor, run.id);
  expect(draft.state).toBe("succeeded");
  expect(draft.answer).toBe("09:00–17:00 UTC");
  expect(
    (await f.ai.request(f.owner.actor, f.initial.conversation.id, key)).id,
  ).toBe(run.id);
  expect(
    JSON.stringify(
      await f.chat.getEvents(f.visitor, f.initial.conversation.id, "0"),
    ),
  ).not.toContain("09:00–17:00 UTC");
  const stranger = await memberFixture();
  await expect(f.ai.get(stranger.actor, run.id)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});
test("takeover during generation fences the draft and unpublishing sources invalidates answers", async () => {
  let enter!: () => void, finish!: (value: any) => void;
  const ready = new Promise<void>((resolve) => (enter = resolve));
  const f = await fixture({
    async generate(input) {
      enter();
      return new Promise((resolve) => {
        finish = () =>
          resolve({
            answer: "Old answer",
            citation_ids: [input.sources[0]!.id],
            handoff: false,
          });
      });
    },
  });
  const run = await f.ai.request(
    f.owner.actor,
    f.initial.conversation.id,
    randomUUID(),
  );
  const executing = f.ai.execute(f.owner.actor.workspaceId, run.id);
  await ready;
  await f.chat.assign(
    f.owner.actor,
    f.initial.conversation.id,
    f.owner.actor.membershipId,
    f.initial.conversation.version,
  );
  finish(undefined);
  await executing;
  expect((await f.ai.get(f.owner.actor, run.id)).state).toBe("suppressed");
  const other = await fixture({
    async generate(input) {
      await f.kb.save(f.owner.actor, f.site.id, {
        title: "Wrong-site change",
        body: "x",
        published: true,
      });
      return {
        answer: "Outdated",
        citation_ids: [input.sources[0]!.id],
        handoff: false,
      };
    },
  });
  const second = await other.ai.request(
    other.owner.actor,
    other.initial.conversation.id,
    randomUUID(),
  );
  await other.kb.save(
    other.owner.actor,
    other.site.id,
    {
      title: "Support hours",
      body: "Support hours are Monday to Friday, 09:00–17:00 UTC.",
      published: false,
    },
    other.source.id,
    other.source.version,
  );
  await other.ai.execute(other.owner.actor.workspaceId, second.id);
  expect((await other.ai.get(other.owner.actor, second.id)).state).toBe(
    "suppressed",
  );
});
test("admission reserves a bounded number of unpriced CLI calls; uncertain errors are not automatically retried", async () => {
  let calls = 0;
  const f = await fixture(
    {
      async generate() {
        calls++;
        throw new Error("provider details and secret");
      },
    },
    1,
  );
  const run = await f.ai.request(
    f.owner.actor,
    f.initial.conversation.id,
    randomUUID(),
  );
  await f.ai.execute(f.owner.actor.workspaceId, run.id);
  await f.ai.execute(f.owner.actor.workspaceId, run.id);
  const failed = await f.ai.get(f.owner.actor, run.id);
  expect(failed.state).toBe("unknown");
  expect(JSON.stringify(failed)).not.toContain("secret");
  expect(calls).toBe(1);
  await expect(
    f.ai.request(f.owner.actor, f.initial.conversation.id, randomUUID()),
  ).rejects.toMatchObject({ code: "AI_CALL_LIMIT" });
});
test("new visitor messages and unpublished knowledge invalidate a completed draft; pre-call expiry releases its reservation", async () => {
  const f = await fixture(
    {
      async generate(input) {
        return {
          answer: "Supported hours",
          citation_ids: [input.sources[0]!.id],
          handoff: false,
        };
      },
    },
    1,
  );
  const run = await f.ai.request(
    f.owner.actor,
    f.initial.conversation.id,
    randomUUID(),
  );
  await f.ai.execute(f.owner.actor.workspaceId, run.id);
  await f.chat.sendMessage(f.visitor, f.initial.conversation.id, {
    client_message_id: randomUUID(),
    body: "New question about support hours",
    attachment_ids: [],
  });
  expect((await f.ai.get(f.owner.actor, run.id)).answer).toBeNull();
  const other = await fixture(
    {
      async generate() {
        throw new Error("Must not run");
      },
    },
    1,
  );
  const expired = await other.ai.request(
    other.owner.actor,
    other.initial.conversation.id,
    randomUUID(),
  );
  const root = new Pool({ connectionString: c.migrationUrl });
  try {
    await root.query(
      "UPDATE ai_runs SET deadline_at=now()-interval'1 second' WHERE id=$1",
      [expired.id],
    );
  } finally {
    await root.end();
  }
  await other.ai.expire(other.owner.actor.workspaceId);
  expect((await other.ai.get(other.owner.actor, expired.id)).state).toBe(
    "suppressed",
  );
  await expect(
    other.ai.request(
      other.owner.actor,
      other.initial.conversation.id,
      randomUUID(),
    ),
  ).resolves.toHaveProperty("id");
});
