import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { KnowledgeService } from "../../packages/domain/src/knowledge/service.js";
import { AIService } from "../../packages/domain/src/ai/service.js";
const db = attachmentDatabase();
beforeAll(() => db.start());
afterAll(() => db.stop());
const questions = () =>
  Array.from({ length: 20 }, (_, i) => `Support hours question ${i}?`);
async function fixture() {
  const owner = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(owner.actor, {
    name: "Activation",
    origin: "https://activation.example.test",
  });
  let calls = 0;
  const provider = {
    identity: () => ({
      provider: "fixture",
      model: "fixed-v1",
      prompt: "v1",
      retrieval: "v1",
      chunking: "v1",
    }),
    async generate(input: any) {
      calls++;
      return {
        answer: "Support hours: weekdays",
        citation_ids: input.sources.map((s: any) => s.id),
        handoff: false,
      };
    },
  };
  const ai = new AIService(db.pool, new Map([["codex", provider]]));
  await ai.configure(owner.actor, site.id, {
    provider: "codex",
    enabled: true,
    call_limit: 100,
  });
  const kb = new KnowledgeService(db.pool);
  const staged = await kb.stage(owner.actor, site.id, {
    title: "Support",
    body: "Support hours are weekdays",
    locale: "en",
  });
  const published = await kb.publish(
    owner.actor,
    site.id,
    staged.source.id,
    staged.version.id,
    staged.source.version,
  );
  return {
    owner,
    site,
    ai,
    kb,
    staged,
    published,
    provider,
    calls: () => calls,
  };
}
test("twenty private actual executions require twenty hash-bound manual reviews before approval", async () => {
  const f = await fixture();
  const suite = await f.ai.beginActivation(f.owner.actor, f.site.id, {
    questions: questions(),
    request_key: randomUUID(),
  });
  await expect(
    f.ai.approveActivation(f.owner.actor, f.site.id, suite.id, {
      acknowledge: true,
      snapshot_sha256: suite.snapshot_sha256,
    }),
  ).rejects.toMatchObject({ code: "AI_ACTIVATION_INCOMPLETE" });
  for (let i = 0; i < 20; i++)
    await f.ai.advanceActivation(f.owner.actor.workspaceId);
  const result = await f.ai.activation(f.owner.actor, f.site.id, suite.id);
  expect(f.calls()).toBe(20);
  expect(result.cases).toHaveLength(20);
  expect(result.can_approve).toBe(false);
  for (const item of result.cases)
    await f.ai.reviewActivation(f.owner.actor, f.site.id, suite.id, item.id, {
      label: "grounded",
      answer_sha256: item.answer_sha256!,
    });
  await f.ai.approveActivation(f.owner.actor, f.site.id, suite.id, {
    acknowledge: true,
    snapshot_sha256: result.snapshot_sha256,
  });
  const settings = await f.ai.settings(f.owner.actor, f.site.id);
  expect(settings.approval_current).toBe(true);
  expect(settings.autopilot_enabled).toBe(false);
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int AS n FROM conversations WHERE workspace_id=$1",
        [f.owner.actor.workspaceId],
      )
    ).rows[0].n,
  ).toBe(0);
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int AS n FROM outbox_events WHERE workspace_id=$1 AND event_type='message.created'",
        [f.owner.actor.workspaceId],
      )
    ).rows[0].n,
  ).toBe(0);
});
test("activation bounds and distinct questions reject before provider admission", async () => {
  const f = await fixture();
  for (const q of [
    questions().slice(1),
    Array(20).fill("same"),
    ["x".repeat(8001), ...questions().slice(1)],
  ])
    await expect(
      f.ai.beginActivation(f.owner.actor, f.site.id, {
        questions: q,
        request_key: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "INVALID_ACTIVATION_QUESTIONS" });
  expect(f.calls()).toBe(0);
});
test("activation is Admin-only, private by generic run id, site scoped, and hash bound", async () => {
  const f = await fixture(),
    agent = await db.member("agent", f.owner.actor.workspaceId),
    other = await fixture();
  const suite = await f.ai.beginActivation(f.owner.actor, f.site.id, {
    questions: questions(),
    request_key: randomUUID(),
  });
  await f.ai.advanceActivation(f.owner.actor.workspaceId);
  const view = await f.ai.activation(f.owner.actor, f.site.id, suite.id),
    item = view.cases[0];
  await expect(
    f.ai.activation(agent.actor, f.site.id, suite.id),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    f.ai.activation(other.owner.actor, other.site.id, suite.id),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    f.ai.activation(f.owner.actor, randomUUID(), suite.id),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.ai.get(f.owner.actor, item.run_id)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(
    f.ai.reviewActivation(f.owner.actor, f.site.id, suite.id, item.id, {
      label: "grounded",
      answer_sha256: "0".repeat(64),
    }),
  ).rejects.toMatchObject({ code: "AI_REVIEW_CHANGED" });
  await f.ai.reviewActivation(f.owner.actor, f.site.id, suite.id, item.id, {
    label: "bad",
    answer_sha256: item.answer_sha256,
  });
  expect(
    (await f.ai.activation(f.owner.actor, f.site.id, suite.id)).can_approve,
  ).toBe(false);
});
test("restart continues serial actual cases, unpublished staging preserves snapshot, published content invalidates reviews", async () => {
  const f = await fixture();
  const suite = await f.ai.beginActivation(f.owner.actor, f.site.id, {
    questions: questions(),
    request_key: randomUUID(),
  });
  await f.ai.advanceActivation(f.owner.actor.workspaceId);
  const restarted = new AIService(db.pool, new Map([["codex", f.provider]]));
  await restarted.advanceActivation(f.owner.actor.workspaceId);
  expect(f.calls()).toBe(2);
  const before = await restarted.activation(f.owner.actor, f.site.id, suite.id);
  const staged = await f.kb.stage(
    f.owner.actor,
    f.site.id,
    { title: "Support", body: "Support hours new candidate", locale: "en" },
    f.staged.source.id,
    f.published.version,
  );
  await restarted.reviewActivation(
    f.owner.actor,
    f.site.id,
    suite.id,
    before.cases[0].id,
    { label: "grounded", answer_sha256: before.cases[0].answer_sha256 },
  );
  await f.kb.publish(
    f.owner.actor,
    f.site.id,
    staged.source.id,
    staged.version.id,
    staged.source.version,
  );
  await expect(
    restarted.reviewActivation(
      f.owner.actor,
      f.site.id,
      suite.id,
      before.cases[1].id,
      { label: "grounded", answer_sha256: before.cases[1].answer_sha256 },
    ),
  ).rejects.toMatchObject({ code: "AI_ACTIVATION_STALE" });
  await restarted.advanceActivation(f.owner.actor.workspaceId);
  expect(f.calls()).toBe(2);
  expect(
    (await restarted.activation(f.owner.actor, f.site.id, suite.id)).state,
  ).toBe("failed");
});
test("unpinned provider can use copilot but cannot begin activation; changing pinned model invalidates existing suite", async () => {
  const f = await fixture();
  const unpinned = new AIService(
    db.pool,
    new Map([["codex", { generate: f.provider.generate }]]),
  );
  await expect(
    unpinned.beginActivation(f.owner.actor, f.site.id, {
      questions: questions(),
      request_key: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "AI_IDENTITY_UNPINNED" });
  const suite = await f.ai.beginActivation(f.owner.actor, f.site.id, {
    questions: questions(),
    request_key: randomUUID(),
  });
  const replacement = new AIService(
    db.pool,
    new Map([
      [
        "codex",
        {
          ...f.provider,
          identity: () => ({ ...f.provider.identity(), model: "fixed-v2" }),
        },
      ],
    ]),
  );
  await replacement.advanceActivation(f.owner.actor.workspaceId);
  expect(
    (await replacement.activation(f.owner.actor, f.site.id, suite.id)).state,
  ).toBe("failed");
  expect(f.calls()).toBe(0);
});
test("priced activation reserves only the admitted case and budget rejection produces no additional actual calls", async () => {
  const f = await fixture();
  let pricedCalls = 0;
  const price = {
    provider: "codex",
    model: "bounded-fixture",
    version: "fixture-v1",
    currency: "USD" as const,
    input_micros_per_million: "1000000",
    output_micros_per_million: "1000000",
    reasoning_micros_per_million: "0",
    max_input_tokens: 1000,
    max_output_tokens: 100,
    max_reasoning_tokens: 0,
    max_attempts: 1,
    usage_lookup: false,
  };
  const ai = new AIService(
    db.pool,
    new Map([
      [
        "codex",
        {
          identity: f.provider.identity,
          metadata: () => ({
            accounting: "priced" as const,
            bounded: true as const,
            price,
            funding: "selfhosted" as const,
            embeddings: false as const,
            usageLookup: false,
          }),
          async generate(input: any) {
            pricedCalls++;
            return {
              answer: "Support weekdays",
              citation_ids: input.sources.map((x: any) => x.id),
              handoff: false,
              usage: {
                input_tokens: 900,
                output_tokens: 100,
                reasoning_tokens: 0,
                attempts: 1,
              },
            };
          },
        },
      ],
    ]),
  );
  await ai.configureBudget(f.owner.actor, null, {
    funding: "selfhosted",
    daily_limit_micros: "2000",
    monthly_limit_micros: "2000",
    expected_version: 0,
  });
  const suite = await ai.beginActivation(f.owner.actor, f.site.id, {
    questions: questions(),
    request_key: randomUUID(),
  });
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int AS n FROM ai_usage_reservations WHERE workspace_id=$1",
        [f.owner.actor.workspaceId],
      )
    ).rows[0].n,
  ).toBe(0);
  await ai.advanceActivation(f.owner.actor.workspaceId);
  await ai.advanceActivation(f.owner.actor.workspaceId);
  expect(pricedCalls).toBe(1);
  const view = await ai.activation(f.owner.actor, f.site.id, suite.id);
  expect(view.cases[0].state).toBe("succeeded");
  expect(view.cases[1].state).toBe("failed");
  expect(
    (
      await db.root.query("SELECT state FROM ai_call_ledger WHERE run_id=$1", [
        view.cases[0].run_id,
      ])
    ).rows[0].state,
  ).toBe("used");
});
