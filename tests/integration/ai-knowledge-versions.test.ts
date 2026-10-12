import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { KnowledgeService } from "../../packages/domain/src/knowledge/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { AIService } from "../../packages/domain/src/ai/service.js";
import type { AIProvider } from "../../packages/domain/src/ports/ai-provider.js";

const db = attachmentDatabase();
beforeAll(() => db.start());
afterAll(() => db.stop());

async function fixture(provider: AIProvider) {
  const owner = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(owner.actor, {
    name: "Versioned copilot",
    origin: "https://versioned.example.test",
  });
  const kb = new KnowledgeService(db.pool);
  const draft = await kb.stage(owner.actor, site.id, {
    title: "Support hours",
    body: "Support hours are Monday to Friday from 09:00 to 17:00 UTC.",
    locale: "en",
  });
  const published = await kb.publish(
    owner.actor,
    site.id,
    draft.source.id,
    draft.version.id,
    draft.source.version,
  );
  const visitors = new VisitorService(db.pool, db.auth, db.config);
  const session = await visitors.createSession(
    site.public_key,
    "https://versioned.example.test",
  );
  const visitor = await visitors.authenticate(session.token);
  const chat = new ConversationsService(db.pool);
  const initial = await chat.createConversation(
    visitor,
    {
      first_message: {
        client_message_id: randomUUID(),
        body: "When are support hours?",
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  const ai = new AIService(db.pool, new Map([["codex", provider]]));
  await ai.configure(owner.actor, site.id, {
    provider: "codex",
    enabled: true,
    call_limit: 20,
  });
  return { owner, site, kb, draft, published, ai, initial };
}

test("copilot retrieves the published immutable version after the source edit counter advances", async () => {
  let captured: string[] = [];
  const f = await fixture({
    async generate(input) {
      captured = input.sources.map((x) => x.text);
      return {
        answer: "09:00–17:00 UTC",
        citation_ids: input.sources.map((x) => x.id),
        handoff: !input.sources.length,
      };
    },
  });
  const run = await f.ai.request(
    f.owner.actor,
    f.initial.conversation.id,
    randomUUID(),
  );
  await f.ai.execute(f.owner.actor.workspaceId, run.id);
  expect(captured.join("\n")).toContain("09:00 to 17:00 UTC");
  expect((await f.ai.get(f.owner.actor, run.id)).citation_ids).toHaveLength(1);
});

test("publishing an unrelated source during inference preserves an answer grounded in an unchanged version", async () => {
  let finish!: () => void, enter!: () => void;
  const ready = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const f = await fixture({
    async generate(input) {
      enter();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return {
        answer: "09:00–17:00 UTC",
        citation_ids: input.sources.map((x) => x.id),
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
  const unrelated = await f.kb.stage(f.owner.actor, f.site.id, {
    title: "Delivery",
    body: "Delivery takes three days.",
    locale: "en",
  });
  await f.kb.publish(
    f.owner.actor,
    f.site.id,
    unrelated.source.id,
    unrelated.version.id,
    unrelated.source.version,
  );
  finish();
  await executing;
  const result = await f.ai.get(f.owner.actor, run.id);
  expect(result.state).toBe("succeeded");
  expect(result.answer).toBe("09:00–17:00 UTC");
});
