import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { KnowledgeService } from "../../packages/domain/src/knowledge/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { AIService } from "../../packages/domain/src/ai/service.js";
import type {
  AIProvider,
  GenerateInput,
} from "../../packages/domain/src/ports/ai-provider.js";
const db = attachmentDatabase();
beforeAll(() => db.start());
afterAll(() => db.stop());
async function fixture(provider: AIProvider) {
  const owner = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(owner.actor, {
    name: "Purposes",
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
  return {
    owner,
    site,
    visitor,
    chat,
    initial,
    ai,
    kb: new KnowledgeService(db.pool),
  };
}
for (const purpose of ["rephrase", "translate", "summary"] as const) {
  test(`${purpose} stays private without knowledge and carries bounded public inputs`, async () => {
    let captured: GenerateInput | undefined,
      calls = 0;
    const f = await fixture({
      async generate(input) {
        captured = input;
        calls++;
        return {
          answer: "Private transformation",
          citation_ids: [],
          handoff: false,
        };
      },
    });
    const note = await f.chat.sendMessage(
      f.owner.actor,
      f.initial.conversation.id,
      {
        client_message_id: randomUUID(),
        body: "NEVER PRIVATE NOTE",
        visibility: "private",
        attachment_ids: [],
        expected_version: f.initial.conversation.version,
      },
    );
    const publicMessage = await f.chat.sendMessage(
      f.owner.actor,
      f.initial.conversation.id,
      {
        client_message_id: randomUUID(),
        body: "Support operates weekdays",
        attachment_ids: [],
        expected_version: note.conversation.version,
      },
    );
    const options =
      purpose === "summary"
        ? { purpose }
        : {
            purpose,
            message_id: publicMessage.message.id,
            ...(purpose === "translate"
              ? { target_locale: "ru" as const }
              : {}),
          };
    const key = randomUUID();
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      key,
      options,
    );
    expect(
      (
        await f.ai.request(
          f.owner.actor,
          f.initial.conversation.id,
          key,
          options,
        )
      ).id,
    ).toBe(run.id);
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    expect(calls).toBe(1);
    expect(captured?.purpose).toBe(purpose);
    expect(JSON.stringify(captured)).not.toContain("NEVER PRIVATE NOTE");
    if (purpose !== "summary")
      expect(captured?.selected_text).toBe("Support operates weekdays");
    if (purpose === "summary")
      expect(JSON.stringify(captured?.messages)).toContain(
        "Support operates weekdays",
      );
    if (purpose === "translate") expect(captured?.target_locale).toBe("ru");
    expect((await f.ai.get(f.owner.actor, run.id)).state).toBe("succeeded");
    expect(
      JSON.stringify(
        await f.chat.getEvents(f.visitor, f.initial.conversation.id, "0"),
      ),
    ).not.toContain("Private transformation");
    await expect(
      f.ai.request(f.owner.actor, f.initial.conversation.id, key, {
        purpose: "draft",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    if (purpose !== "summary")
      await expect(
        f.ai.request(f.owner.actor, f.initial.conversation.id, key, {
          ...options,
          message_id: f.initial.message.id,
        }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    if (purpose === "translate")
      await expect(
        f.ai.request(f.owner.actor, f.initial.conversation.id, key, {
          ...options,
          target_locale: "en",
        }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });
}
test("domain rejects private and foreign selections and invalid purpose combinations before reserving", async () => {
  const f = await fixture({
    async generate() {
      throw new Error("Must never call");
    },
  });
  const note = await f.chat.sendMessage(
    f.owner.actor,
    f.initial.conversation.id,
    {
      client_message_id: randomUUID(),
      body: "PRIVATE",
      visibility: "private",
      attachment_ids: [],
      expected_version: f.initial.conversation.version,
    },
  );
  const foreign = await fixture({
    async generate() {
      throw new Error("Must never call");
    },
  });
  const visitors = new VisitorService(db.pool, db.auth, db.config);
  const session = await visitors.createSession(
    f.site.public_key,
    "https://purposes.example.test",
  );
  const otherVisitor = await visitors.authenticate(session.token);
  const otherConversation = await f.chat.createConversation(
    otherVisitor,
    {
      first_message: {
        client_message_id: randomUUID(),
        body: "FOREIGN SAME WORKSPACE",
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  for (const message_id of [
    note.message.id,
    foreign.initial.message.id,
    otherConversation.message.id,
    randomUUID(),
  ])
    await expect(
      f.ai.request(f.owner.actor, f.initial.conversation.id, randomUUID(), {
        purpose: "rephrase",
        message_id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  for (const options of [
    { purpose: "translate", message_id: f.initial.message.id },
    {
      purpose: "rephrase",
      message_id: f.initial.message.id,
      target_locale: "ru",
    },
    { purpose: "summary", message_id: f.initial.message.id },
    { purpose: "other" },
    { purpose: null },
    { purpose: "summary", target_locale: "ru" },
    { purpose: "draft", unexpected: true },
    { purpose: "translate", message_id: "bad", target_locale: "ru" },
  ])
    await expect(
      f.ai.request(
        f.owner.actor,
        f.initial.conversation.id,
        randomUUID(),
        options as any,
      ),
    ).rejects.toMatchObject({ code: "INVALID_AI_OPTIONS" });
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int AS count FROM ai_call_ledger WHERE workspace_id=$1",
        [f.owner.actor.workspaceId],
      )
    ).rows[0].count,
  ).toBe(0);
});
for (const effect of ["replace", "unpublish", "archive"] as const)
  for (const timing of ["inflight", "completed"] as const) {
    test(`${effect} suppresses ${timing} grounded draft and preserves safe citation provenance`, async () => {
      let enter!: () => void, finish!: () => void;
      const ready = new Promise<void>((resolve) => (enter = resolve));
      const f = await fixture({
        async generate(input) {
          enter();
          if (timing === "inflight")
            await new Promise<void>((resolve) => (finish = resolve));
          return {
            answer: "Supported hours",
            citation_ids: input.sources.map((x) => x.id),
            handoff: false,
          };
        },
      });
      const staged = await f.kb.stage(f.owner.actor, f.site.id, {
        title: "Support hours",
        body: "Support hours are weekdays",
        locale: "en",
      });
      const published = await f.kb.publish(
        f.owner.actor,
        f.site.id,
        staged.source.id,
        staged.version.id,
        staged.source.version,
      );
      const key = randomUUID();
      const run = await f.ai.request(
        f.owner.actor,
        f.initial.conversation.id,
        key,
      );
      const executing = f.ai.execute(f.owner.actor.workspaceId, run.id);
      await ready;
      if (timing === "completed") {
        await executing;
        const result = await f.ai.get(f.owner.actor, run.id);
        expect(result.citations[0]).toMatchObject({
          source_id: published.id,
          source_version_id: staged.version.id,
          title: "Support hours",
        });
        expect(JSON.stringify(result.citations)).not.toContain("weekdays");
      }
      if (effect === "replace") {
        const next = await f.kb.stage(
          f.owner.actor,
          f.site.id,
          {
            title: "New hours",
            body: "Support hours are weekends",
            locale: "en",
          },
          published.id,
          published.version,
        );
        await f.kb.publish(
          f.owner.actor,
          f.site.id,
          published.id,
          next.version.id,
          next.source.version,
        );
      } else if (effect === "unpublish")
        await f.kb.unpublish(
          f.owner.actor,
          f.site.id,
          published.id,
          published.version,
        );
      else
        await f.kb.remove(
          f.owner.actor,
          f.site.id,
          published.id,
          published.version,
        );
      if (timing === "inflight") {
        finish();
        await executing;
      }
      const result = await f.ai.get(f.owner.actor, run.id);
      expect(result.state).toBe("suppressed");
      expect(result.answer).toBeNull();
      expect(result.citation_ids).toEqual([]);
      const replay = await f.ai.request(
        f.owner.actor,
        f.initial.conversation.id,
        key,
      );
      expect(replay.answer).toBeNull();
      expect(replay.citation_ids).toEqual([]);
    });
  }
test("publication change before retrieval suppresses the queued draft without an ungrounded call", async () => {
  let calls = 0;
  const f = await fixture({
    async generate() {
      calls++;
      return { answer: "Unsafe", citation_ids: [], handoff: true };
    },
  });
  const staged = await f.kb.stage(f.owner.actor, f.site.id, {
    title: "Hours",
    body: "Support hours are weekdays",
    locale: "en",
  });
  const published = await f.kb.publish(
    f.owner.actor,
    f.site.id,
    staged.source.id,
    staged.version.id,
    staged.source.version,
  );
  const run = await f.ai.request(
    f.owner.actor,
    f.initial.conversation.id,
    randomUUID(),
  );
  await f.kb.unpublish(
    f.owner.actor,
    f.site.id,
    published.id,
    published.version,
  );
  await f.ai.execute(f.owner.actor.workspaceId, run.id);
  expect(calls).toBe(0);
  expect((await f.ai.get(f.owner.actor, run.id)).state).toBe("suppressed");
});
test("an unrelated publication preserves a completed grounded draft", async () => {
  const f = await fixture({
    async generate(input) {
      return {
        answer: "Supported hours",
        citation_ids: input.sources.map((x) => x.id),
        handoff: false,
      };
    },
  });
  const staged = await f.kb.stage(f.owner.actor, f.site.id, {
    title: "Hours",
    body: "Support hours are weekdays",
    locale: "en",
  });
  await f.kb.publish(
    f.owner.actor,
    f.site.id,
    staged.source.id,
    staged.version.id,
    staged.source.version,
  );
  const run = await f.ai.request(
    f.owner.actor,
    f.initial.conversation.id,
    randomUUID(),
  );
  await f.ai.execute(f.owner.actor.workspaceId, run.id);
  const unrelated = await f.kb.stage(f.owner.actor, f.site.id, {
    title: "Delivery",
    body: "Delivery takes three days",
    locale: "en",
  });
  await f.kb.publish(
    f.owner.actor,
    f.site.id,
    unrelated.source.id,
    unrelated.version.id,
    unrelated.source.version,
  );
  expect((await f.ai.get(f.owner.actor, run.id)).state).toBe("succeeded");
});
