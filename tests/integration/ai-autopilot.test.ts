import { randomUUID } from "node:crypto";
import { DomainError } from "../../packages/contracts/src/common.js";
import { afterAll, beforeAll, expect, test } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { KnowledgeService } from "../../packages/domain/src/knowledge/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { AIService } from "../../packages/domain/src/ai/service.js";
import type {
  GenerateInput,
  GeneratedReply,
} from "../../packages/domain/src/ports/ai-provider.js";
const db = attachmentDatabase();
beforeAll(() => db.start());
afterAll(() => db.stop());
async function fixture() {
  const owner = await db.member(),
    site = await new WorkspacesService(db.pool).createSite(owner.actor, {
      name: "Autopilot",
      origin: "https://autopilot.example.test",
    });
  let calls = 0;
  let behavior: ((input: GenerateInput) => Promise<GeneratedReply>) | undefined;
  const provider = {
    identity: () => ({
      provider: "fixture",
      model: "fixed-v1",
      prompt: "v1",
      retrieval: "v1",
      chunking: "v1",
    }),
    async generate(input: GenerateInput) {
      calls++;
      return behavior
        ? behavior(input)
        : {
            answer: "Support weekdays",
            citation_ids: input.sources.map((x) => x.id),
            handoff: false,
          };
    },
  };
  const ai = new AIService(db.pool, new Map([["codex", provider]])),
    kb = new KnowledgeService(db.pool);
  await ai.configure(owner.actor, site.id, {
    enabled: true,
    provider: "codex",
    call_limit: 100,
  });
  const staged = await kb.stage(owner.actor, site.id, {
      title: "Support hours",
      body: "Support hours weekdays",
      locale: "en",
    }),
    published = await kb.publish(
      owner.actor,
      site.id,
      staged.source.id,
      staged.version.id,
      staged.source.version,
    );
  const suite = await ai.beginActivation(owner.actor, site.id, {
    questions: Array.from({ length: 20 }, (_, i) => `Support hours ${i}`),
    request_key: randomUUID(),
  });
  for (let i = 0; i < 20; i++)
    await ai.advanceActivation(owner.actor.workspaceId);
  const result = await ai.activation(owner.actor, site.id, suite.id);
  for (const c of result.cases)
    await ai.reviewActivation(owner.actor, site.id, suite.id, c.id, {
      label: "grounded",
      answer_sha256: c.answer_sha256,
    });
  const approved = await ai.approveActivation(owner.actor, site.id, suite.id, {
    acknowledge: true,
    snapshot_sha256: result.snapshot_sha256,
  });
  await ai.configureAutopilot(owner.actor, site.id, {
    enabled: true,
    expected_version: approved.autopilot_version,
  });
  calls = 0;
  const vs = new VisitorService(db.pool, db.auth, db.config),
    session = await vs.createSession(
      site.public_key,
      "https://autopilot.example.test",
    ),
    visitor = await vs.authenticate(session.token),
    chat = new ConversationsService(db.pool);
  const initial = await chat.createConversation(
    visitor,
    {
      first_message: {
        body: "Support hours?",
        attachment_ids: [],
        client_message_id: randomUUID(),
      },
    },
    randomUUID(),
  );
  const runs = async () =>
    (
      await db.root.query(
        "SELECT * FROM ai_runs WHERE conversation_id=$1 ORDER BY created_at,id",
        [initial.conversation.id],
      )
    ).rows;
  const ready = async () => {
    await db.root.query(
      "UPDATE ai_runs SET not_before=now()-interval'1 second' WHERE conversation_id=$1 AND state='queued'",
      [initial.conversation.id],
    );
    return (await runs()).find((r) => r.state === "queued");
  };
  const send = () =>
    chat.sendMessage(visitor, initial.conversation.id, {
      body: "Support hours again?",
      attachment_ids: [],
      client_message_id: randomUUID(),
    });
  return {
    owner,
    site,
    ai,
    kb,
    published,
    staged,
    chat,
    visitor,
    initial,
    provider,
    runs,
    ready,
    send,
    calls: () => calls,
    behavior: (value: typeof behavior) => {
      behavior = value;
    },
  };
}
test("two accepted visitor turns debounce to one metadata-only latest run and publish once without visitor fence increment", async () => {
  const f = await fixture();
  expect(f.initial.conversation.handling_mode).toBe("ai_active");
  const before = (await f.runs())[0];
  await new Promise((resolve) => setTimeout(resolve, 300));
  await f.send();
  const runs = await f.runs();
  expect(
    new Date(runs[0].not_before).getTime() -
      new Date(before.not_before).getTime(),
  ).toBeGreaterThanOrEqual(250);
  expect(
    new Date(runs[0].deadline_at).getTime() -
      new Date(runs[0].not_before).getTime(),
  ).toBe(19000);
  expect(runs).toHaveLength(1);
  expect(runs[0].handling_version).toBe(3);
  expect(runs[0].trigger_seq).toBe("2");
  expect(f.calls()).toBe(0);
  expect(
    (
      await db.root.query("SELECT 1 FROM ai_call_ledger WHERE run_id=$1", [
        runs[0].id,
      ])
    ).rows,
  ).toHaveLength(0);
  const run = await f.ready();
  await f.ai.execute(f.owner.actor.workspaceId, run.id);
  await f.ai.execute(f.owner.actor.workspaceId, run.id);
  const conv = await f.chat.getConversation(
    f.owner.actor,
    f.initial.conversation.id,
  );
  expect(conv.handling_mode).toBe("ai_active");
  expect(conv.handling_version).toBe(3);
  expect(conv.last_ai_answered_trigger_seq).toBe("2");
  expect(f.calls()).toBe(1);
  const messages = await f.chat.getMessages(f.visitor, conv.id);
  expect(messages.items.filter((x) => x.sender_kind === "ai")).toHaveLength(1);
  expect(messages.items.at(-1)?.public_seq).toBe("3");
  await f.ai.expire(f.owner.actor.workspaceId);
  expect(
    (await f.chat.getConversation(f.owner.actor, conv.id)).handling_mode,
  ).toBe("ai_active");
});
test("running plus queued followup is single flight and a restarted dispatcher wakes durable latest turn", async () => {
  const f = await fixture();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r));
  f.behavior(async (input) => {
    entered();
    await gate;
    return {
      answer: "Supported",
      citation_ids: input.sources.map((x) => x.id),
      handoff: false,
    };
  });
  const run = await f.ready(),
    pending = f.ai.execute(f.owner.actor.workspaceId, run.id);
  await started;
  await f.send();
  const next = await f.ready();
  await f.ai.execute(f.owner.actor.workspaceId, next.id);
  expect(f.calls()).toBe(1);
  release();
  await pending;
  expect((await f.runs()).find((r) => r.id === run.id)?.state).toBe(
    "suppressed",
  );
  expect(
    (
      await db.root.query("SELECT kind FROM scheduler_due WHERE ref_id=$1", [
        next.id,
      ])
    ).rows
      .map((x) => x.kind)
      .sort(),
  ).toEqual(["ai.run", "ai.watchdog"]);
  f.behavior(undefined);
  const restarted = new AIService(db.pool, new Map([["codex", f.provider]]));
  await restarted.execute(f.owner.actor.workspaceId, next.id);
  expect(f.calls()).toBe(2);
  expect(
    (
      await f.chat.getMessages(f.visitor, f.initial.conversation.id)
    ).items.filter((x) => x.sender_kind === "ai"),
  ).toHaveLength(1);
  for (let i = 0; i < 3; i++) {
    await f.send();
    await restarted.execute(f.owner.actor.workspaceId, (await f.ready()).id);
  }
  await f.send();
  await restarted.execute(f.owner.actor.workspaceId, (await f.ready()).id);
  expect(f.calls()).toBe(5); // Includes the first discarded actual invocation.
});
test("independent watchdog hands off queued latest fence while provider remains busy and preserves old callback suppression", async () => {
  const f = await fixture();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r));
  f.behavior(async (input) => {
    entered();
    await gate;
    return {
      answer: "Supported",
      citation_ids: input.sources.map((x) => x.id),
      handoff: false,
    };
  });
  const run = await f.ready(),
    pending = f.ai.execute(f.owner.actor.workspaceId, run.id);
  await started;
  await f.send();
  const next = await f.ready();
  await db.root.query(
    "UPDATE ai_runs SET deadline_at=now()+interval'500 milliseconds' WHERE id=$1",
    [next.id],
  );
  await db.root.query(
    "UPDATE scheduler_due SET due_at=now() WHERE kind='ai.watchdog' AND ref_id=$1",
    [next.id],
  );
  await f.ai.watchdog(db.jobs);
  expect(
    (await f.chat.getConversation(f.owner.actor, f.initial.conversation.id))
      .handling_mode,
  ).toBe("human_queue");
  release();
  await pending;
  expect(
    (
      await f.chat.getMessages(f.visitor, f.initial.conversation.id)
    ).items.filter((x) => x.sender_kind === "ai"),
  ).toHaveLength(0);
});
test("no matching sources hands off without any generate invocation", async () => {
  const f = await fixture();
  await db.root.query(
    "UPDATE messages SET body='zxqvnonmatching' WHERE id=$1",
    [f.initial.message.id],
  );
  const run = await f.ready();
  await f.ai.execute(f.owner.actor.workspaceId, run.id);
  expect(f.calls()).toBe(0);
  expect(
    (await f.chat.getConversation(f.owner.actor, f.initial.conversation.id))
      .handling_mode,
  ).toBe("human_queue");
});
test("human send takes over atomically and fences a running answer", async () => {
  const f = await fixture();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r));
  f.behavior(async (input) => {
    entered();
    await gate;
    return {
      answer: "Supported",
      citation_ids: input.sources.map((x) => x.id),
      handoff: false,
    };
  });
  const run = await f.ready(),
    pending = f.ai.execute(f.owner.actor.workspaceId, run.id);
  await started;
  await f.chat.sendMessage(f.owner.actor, f.initial.conversation.id, {
    body: "Human answer",
    attachment_ids: [],
    client_message_id: randomUUID(),
    expected_version: f.initial.conversation.version,
  });
  release();
  await pending;
  expect(
    (await f.chat.getConversation(f.owner.actor, f.initial.conversation.id))
      .handling_mode,
  ).toBe("human_active");
  expect(
    (
      await f.chat.getMessages(f.visitor, f.initial.conversation.id)
    ).items.filter((x) => x.sender_kind === "ai"),
  ).toHaveLength(0);
});
test("two explicit clarification failures hand off; ordinary grounded replies reset clarification count", async () => {
  const f = await fixture();
  f.behavior(async (input) => ({
    answer: "Clarify hours?",
    citation_ids: input.sources.map((x) => x.id),
    handoff: false,
    clarification: true,
  }));
  await f.ai.execute(f.owner.actor.workspaceId, (await f.ready()).id);
  await f.send();
  await f.ai.execute(f.owner.actor.workspaceId, (await f.ready()).id);
  expect(f.calls()).toBe(2);
  expect(
    (await f.chat.getConversation(f.owner.actor, f.initial.conversation.id))
      .handling_mode,
  ).toBe("human_queue");
});

test("five actually started generations limit the sixth while multiple queued messages consume no calls", async () => {
  const f = await fixture();
  for (let i = 0; i < 6; i++) await f.send();
  expect((await f.runs()).length).toBe(1);
  expect(f.calls()).toBe(0);
  for (let i = 0; i < 5; i++) {
    if (i) await f.send();
    await f.ai.execute(f.owner.actor.workspaceId, (await f.ready()).id);
  }
  expect(f.calls()).toBe(5);
  await f.send();
  await f.ai.execute(f.owner.actor.workspaceId, (await f.ready()).id);
  expect(f.calls()).toBe(5);
  expect(
    (await f.chat.getConversation(f.owner.actor, f.initial.conversation.id))
      .handling_mode,
  ).toBe("human_queue");
});
for (const change of [
  "unpublish",
  "replace",
  "member-revoke",
  "site-close",
  "provider-change",
] as const)
  test(`running autopilot publication fence rejects ${change}`, async () => {
    const f = await fixture();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((r) => (entered = r)),
      gate = new Promise<void>((r) => (release = r));
    f.behavior(async (input) => {
      entered();
      await gate;
      return {
        answer: "Supported",
        citation_ids: input.sources.map((x) => x.id),
        handoff: false,
      };
    });
    const run = await f.ready(),
      pending = f.ai.execute(f.owner.actor.workspaceId, run.id);
    await started;
    if (change === "unpublish")
      await f.kb.unpublish(
        f.owner.actor,
        f.site.id,
        f.staged.source.id,
        f.published.version,
      );
    if (change === "replace") {
      const replacement = await f.kb.stage(
        f.owner.actor,
        f.site.id,
        { title: "Support hours", body: "Support hours changed", locale: "en" },
        f.staged.source.id,
        f.published.version,
      );
      await f.kb.publish(
        f.owner.actor,
        f.site.id,
        f.staged.source.id,
        replacement.version.id,
        replacement.source.version,
      );
    }
    if (change === "member-revoke")
      await db.root.query(
        "UPDATE memberships SET state='suspended' WHERE id=$1",
        [f.owner.actor.membershipId],
      );
    if (change === "site-close")
      await db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
        f.site.id,
      ]);
    if (change === "provider-change")
      await f.ai.configure(f.owner.actor, f.site.id, {
        enabled: true,
        provider: "codex",
        call_limit: 101,
      });
    release();
    await pending;
    expect(
      (
        await db.root.query(
          "SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1 AND sender_kind='ai'",
          [f.initial.conversation.id],
        )
      ).rows[0].n,
    ).toBe(0);
  });
test("unrelated publication preserves in-flight referenced sources but blocks the next visitor turn", async () => {
  const f = await fixture();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r));
  f.behavior(async (input) => {
    entered();
    await gate;
    return {
      answer: "Supported",
      citation_ids: input.sources.map((x) => x.id),
      handoff: false,
    };
  });
  const run = await f.ready(),
    pending = f.ai.execute(f.owner.actor.workspaceId, run.id);
  await started;
  const unrelated = await f.kb.stage(f.owner.actor, f.site.id, {
    title: "Refunds",
    body: "Refund policy is separate",
    locale: "en",
  });
  await f.kb.publish(
    f.owner.actor,
    f.site.id,
    unrelated.source.id,
    unrelated.version.id,
    unrelated.source.version,
  );
  release();
  await pending;
  expect(
    (
      await f.chat.getMessages(f.visitor, f.initial.conversation.id)
    ).items.filter((x) => x.sender_kind === "ai"),
  ).toHaveLength(1);
  await f.send();
  expect(
    (await f.chat.getConversation(f.owner.actor, f.initial.conversation.id))
      .handling_mode,
  ).toBe("human_queue");
});
test("resume requires current approval and expected version then waits for a new visitor turn", async () => {
  const f = await fixture();
  const handoff = await f.chat.handoff(
    f.visitor,
    f.initial.conversation.id,
    "human_requested",
  );
  expect(
    (
      await f.chat.handoff(
        f.owner.actor,
        handoff.id,
        "human_requested",
        handoff.version - 1,
      )
    ).version,
  ).toBe(handoff.version);
  await expect(
    f.ai.resume(f.owner.actor, handoff.id, handoff.version - 1),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  const resumed = await f.ai.resume(f.owner.actor, handoff.id, handoff.version);
  expect(resumed.handling_mode).toBe("ai_active");
  expect(
    (await f.chat.getEvents(f.visitor, handoff.id, "0")).items.some(
      (x) => x.type === "conversation.ai_resumed",
    ),
  ).toBe(true);
  expect((await f.runs()).filter((x) => x.state === "queued")).toHaveLength(0);
  await f.send();
  expect((await f.runs()).filter((x) => x.state === "queued")).toHaveLength(1);
});
test("human attribution accepts edited proposals, requires changed-source acknowledgement, and binds dedup", async () => {
  const f = await fixture();
  const handoff = await f.chat.handoff(
    f.visitor,
    f.initial.conversation.id,
    "human_requested",
  );
  const run = await f.ai.request(f.owner.actor, handoff.id, randomUUID());
  await f.ai.execute(f.owner.actor.workspaceId, run.id);
  const input = {
    body: "Human edited supported answer",
    attachment_ids: [],
    client_message_id: randomUUID(),
    expected_version: handoff.version,
    ai_run_id: run.id,
  };
  await expect(
    f.chat.sendMessage(f.visitor, handoff.id, input),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    f.chat.sendMessage(f.owner.actor, handoff.id, {
      ...input,
      visibility: "private",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    f.chat.sendMessage(f.owner.actor, handoff.id, {
      ...input,
      ai_run_id: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await f.kb.unpublish(
    f.owner.actor,
    f.site.id,
    f.staged.source.id,
    f.published.version,
  );
  await expect(
    f.chat.sendMessage(f.owner.actor, handoff.id, input),
  ).rejects.toMatchObject({ code: "AI_SOURCE_CHANGED" });
  const sent = await f.chat.sendMessage(f.owner.actor, handoff.id, {
    ...input,
    ai_source_changed_ack: true,
  });
  expect(sent.message.ai_run_id).toBe(run.id);
  expect(sent.message.body).toBe(input.body);
  expect(sent.message.sender_kind).toBe("agent");
  await expect(
    f.chat.sendMessage(f.owner.actor, handoff.id, input),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  expect(
    (
      await f.chat.sendMessage(f.owner.actor, handoff.id, {
        ...input,
        ai_source_changed_ack: true,
      })
    ).message.id,
  ).toBe(sent.message.id);
});
test("four global provider executions and one per workspace are enforced across service instances", async () => {
  const fs = [];
  for (let i = 0; i < 5; i++) fs.push(await fixture());
  const releases: Array<() => void> = [],
    starts: Array<Promise<void>> = [];
  for (const f of fs.slice(0, 4)) {
    let enter!: () => void, release!: () => void;
    starts.push(new Promise<void>((r) => (enter = r)));
    const gate = new Promise<void>((r) => (release = r));
    releases.push(release);
    f.behavior(async (input) => {
      enter();
      await gate;
      return {
        answer: "Support",
        citation_ids: input.sources.map((x) => x.id),
        handoff: false,
      };
    });
  }
  const runs = await Promise.all(fs.map((f) => f.ready()));
  const pending = fs
    .slice(0, 4)
    .map((f, i) => f.ai.execute(f.owner.actor.workspaceId, runs[i].id));
  await Promise.all(starts);
  await fs[4]!.ai.execute(fs[4]!.owner.actor.workspaceId, runs[4].id);
  expect(fs[4]!.calls()).toBe(0);
  expect(
    (await db.root.query("SELECT count(*)::int AS n FROM ai_execution_slots"))
      .rows[0].n,
  ).toBe(4);
  const f = fs[0]!,
    vs = new VisitorService(db.pool, db.auth, db.config),
    session = await vs.createSession(
      f.site.public_key,
      "https://autopilot.example.test",
    ),
    visitor = await vs.authenticate(session.token);
  const extra = await f.chat.createConversation(
    visitor,
    {
      first_message: {
        body: "Support hours?",
        attachment_ids: [],
        client_message_id: randomUUID(),
      },
    },
    randomUUID(),
  );
  const other = (
    await db.root.query(
      "UPDATE ai_runs SET not_before=now()-interval'1 second' WHERE conversation_id=$1 RETURNING id",
      [extra.conversation.id],
    )
  ).rows[0];
  await new AIService(db.pool, new Map([["codex", f.provider]])).execute(
    f.owner.actor.workspaceId,
    other.id,
  );
  expect(f.calls()).toBe(1);
  for (const release of releases) release();
  await Promise.all(pending);
  await fs[4]!.ai.execute(fs[4]!.owner.actor.workspaceId, runs[4].id);
  expect(fs[4]!.calls()).toBe(1);
});
test("invalid structured output hands off with one actual call and no automatic retry", async () => {
  const f = await fixture();
  f.behavior(async () => ({
    answer: "Unsafe unsupported",
    citation_ids: [randomUUID()],
    handoff: false,
  }));
  const run = await f.ready();
  await f.ai.execute(f.owner.actor.workspaceId, run.id);
  await f.ai.execute(f.owner.actor.workspaceId, run.id);
  expect(f.calls()).toBe(1);
  expect(
    (await f.chat.getConversation(f.owner.actor, f.initial.conversation.id))
      .handling_mode,
  ).toBe("human_queue");
  expect(
    (
      await f.chat.getMessages(f.visitor, f.initial.conversation.id)
    ).items.filter((x) => x.sender_kind === "ai"),
  ).toHaveLength(0);
});
test("unknown unresolved generation holds its execution fence across resume and does not parallel retry", async () => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  f.behavior(async (input) => {
    await gate;
    return {
      answer: "Late supported",
      citation_ids: input.sources.map((x) => x.id),
      handoff: false,
    };
  });
  const run = await f.ready();
  await db.root.query(
    "UPDATE ai_runs SET deadline_at=now()+interval'150 milliseconds' WHERE id=$1",
    [run.id],
  );
  await f.ai.execute(f.owner.actor.workspaceId, run.id);
  expect(f.calls()).toBe(1);
  const current = await f.chat.getConversation(
    f.owner.actor,
    f.initial.conversation.id,
  );
  expect(current.handling_mode).toBe("human_queue");
  await f.ai.resume(f.owner.actor, current.id, current.version);
  await f.send();
  const next = await f.ready();
  await new AIService(db.pool, new Map([["codex", f.provider]])).execute(
    f.owner.actor.workspaceId,
    next.id,
  );
  expect(f.calls()).toBe(1);
  release();
  await Promise.resolve();
  await Promise.resolve();
  await f.ai.stop();
  expect(
    (await f.chat.getMessages(f.visitor, current.id)).items.filter(
      (x) => x.sender_kind === "ai",
    ),
  ).toHaveLength(0);
});
test("new visitor atomically supersedes a queued private proposal without losing the autopilot followup", async () => {
  const f = await fixture();
  await f.ai.execute(f.owner.actor.workspaceId, (await f.ready()).id);
  const draft = await f.ai.request(
    f.owner.actor,
    f.initial.conversation.id,
    randomUUID(),
  );
  await f.send();
  const runs = await f.runs();
  expect(runs.find((x) => x.id === draft.id)?.state).toBe("suppressed");
  const queued = runs.filter((x) => x.state === "queued");
  expect(queued).toHaveLength(1);
  expect(queued[0].execution_kind).toBe("autopilot");
  expect(
    (
      await db.root.query("SELECT state FROM ai_call_ledger WHERE run_id=$1", [
        draft.id,
      ])
    ).rows[0].state,
  ).toBe("released");
  await f.ai.execute(f.owner.actor.workspaceId, (await f.ready()).id);
  expect(f.calls()).toBe(2);
});
test("copilot switch is independent of approved autopilot and explicit activation requests", async () => {
  const f = await fixture();
  await f.ai.configure(f.owner.actor, f.site.id, {
    provider: "codex",
    enabled: false,
    call_limit: 100,
  });
  expect((await f.ai.settings(f.owner.actor, f.site.id)).approval_current).toBe(
    true,
  );
  await f.ai.execute(f.owner.actor.workspaceId, (await f.ready()).id);
  expect(f.calls()).toBe(1);
  const suite = await f.ai.beginActivation(f.owner.actor, f.site.id, {
    questions: Array.from({ length: 20 }, (_, i) => `Support hours off ${i}`),
    request_key: randomUUID(),
  });
  await f.ai.advanceActivation(f.owner.actor.workspaceId);
  expect(
    (await f.ai.activation(f.owner.actor, f.site.id, suite.id)).cases[0].state,
  ).toBe("succeeded");
});
test("current private proposal attribution records the human's edited public body", async () => {
  const f = await fixture();
  const row = await f.chat.handoff(
    f.visitor,
    f.initial.conversation.id,
    "human_requested",
  );
  const run = await f.ai.request(f.owner.actor, row.id, randomUUID());
  await f.ai.execute(f.owner.actor.workspaceId, run.id);
  const sent = await f.chat.sendMessage(f.owner.actor, row.id, {
    body: "My edited answer",
    attachment_ids: [],
    client_message_id: randomUUID(),
    expected_version: row.version,
    ai_run_id: run.id,
  });
  expect(sent.message).toMatchObject({
    body: "My edited answer",
    sender_kind: "agent",
    ai_run_id: run.id,
  });
  expect(f.calls()).toBe(1);
});

// Wrap real pg clients to pause or fail a single precise SQL boundary; all data and locks remain PostgreSQL-owned.
function interceptedPool(intercept: (sql: string) => Promise<void>) {
  return {
    connect: async () => {
      const client = await db.pool.connect();
      return new Proxy(client, {
        get(target, key) {
          if (key === "query")
            return async (sql: string, args?: unknown[]) => {
              await intercept(sql);
              return target.query(sql, args);
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  } as typeof db.pool;
}
test("r1 admission reload preserves a newer visitor debounce after workspace-lock interleaving", async () => {
  const f = await fixture(),
    run = await f.ready();
  let signal!: () => void, release!: () => void;
  const reached = new Promise<void>((r) => (signal = r)),
    gate = new Promise<void>((r) => (release = r));
  let paused = false;
  const pool = interceptedPool(async (sql) => {
      if (!paused && sql.startsWith("SELECT id FROM workspaces")) {
        paused = true;
        signal();
        await gate;
      }
    }),
    ai = new AIService(pool, new Map([["codex", f.provider]]));
  const admission = ai.execute(f.owner.actor.workspaceId, run.id);
  await reached;
  const latest = await f.send();
  release();
  await admission;
  const queued = (await f.runs()).find((x) => x.id === run.id);
  expect(queued.state).toBe("queued");
  expect(queued.trigger_seq).toBe(
    (
      await db.root.query("SELECT seq FROM messages WHERE id=$1", [
        latest.message.id,
      ])
    ).rows[0].seq,
  );
  expect(queued.handling_version).toBe(
    (await f.chat.getConversation(f.owner.actor, f.initial.conversation.id))
      .handling_version,
  );
  expect(new Date(queued.not_before).getTime()).toBeGreaterThan(Date.now());
  expect(f.calls()).toBe(0);
  expect(
    (await f.chat.getConversation(f.owner.actor, f.initial.conversation.id))
      .handling_mode,
  ).toBe("ai_active");
});
test("r1 locale change from English to Russian fences running publication with unchanged sources", async () => {
  const f = await fixture();
  let signal!: () => void, release!: () => void;
  const reached = new Promise<void>((r) => (signal = r)),
    gate = new Promise<void>((r) => (release = r));
  f.behavior(async (input) => {
    expect(input.locale).toBe("en");
    signal();
    await gate;
    return {
      answer: "English approved answer",
      citation_ids: input.sources.map((x) => x.id),
      handoff: false,
    };
  });
  const pending = f.ai.execute(f.owner.actor.workspaceId, (await f.ready()).id);
  await reached;
  await db.root.query("UPDATE sites SET default_locale='ru' WHERE id=$1", [
    f.site.id,
  ]);
  release();
  await pending;
  expect(
    (
      await db.root.query(
        "SELECT 1 FROM messages WHERE conversation_id=$1 AND sender_kind='ai'",
        [f.initial.conversation.id],
      )
    ).rows,
  ).toHaveLength(0);
  expect(
    (await f.chat.getConversation(f.owner.actor, f.initial.conversation.id))
      .handling_mode,
  ).toBe("human_queue");
});
test("r1 late rejection contains cleanup failure and preserves durable restartable slot cleanup", async () => {
  const f = await fixture();
  let reject!: (error: Error) => void;
  const providerPending = new Promise<never>((_, r) => (reject = r));
  f.behavior(() => providerPending);
  let failCleanup = false;
  const pool = interceptedPool(async (sql) => {
    if (failCleanup && sql.startsWith("SELECT release_ai_execution"))
      throw new Error("injected cleanup database outage");
  });
  const ai = new AIService(pool, new Map([["codex", f.provider]]));
  const run = await f.ready();
  await db.root.query(
    "UPDATE ai_runs SET deadline_at=now()+interval'150 milliseconds' WHERE id=$1",
    [run.id],
  );
  await ai.execute(f.owner.actor.workspaceId, run.id);
  failCleanup = true;
  reject(new Error("late provider rejection"));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  const settled = await Promise.allSettled(
    (ai as any).lateSettlements as Set<Promise<void>>,
  );
  expect(settled.every((x) => x.status === "fulfilled")).toBe(true);
  expect(
    (
      await db.root.query(
        "SELECT 1 FROM scheduler_due WHERE kind='ai.finish' AND ref_id=$1",
        [run.id],
      )
    ).rows,
  ).toHaveLength(1);
  expect(
    (
      await db.root.query("SELECT 1 FROM ai_execution_slots WHERE run_id=$1", [
        run.id,
      ])
    ).rows,
  ).toHaveLength(1);
  failCleanup = false;
  const restarted = new AIService(db.pool, new Map([["codex", f.provider]]));
  await restarted.tick(db.jobs);
  await restarted.stop();
  expect(
    (
      await db.root.query("SELECT 1 FROM ai_execution_slots WHERE run_id=$1", [
        run.id,
      ])
    ).rows,
  ).toHaveLength(0);
  expect(
    (
      await db.root.query(
        "SELECT 1 FROM scheduler_due WHERE kind='ai.finish' AND ref_id=$1",
        [run.id],
      )
    ).rows,
  ).toHaveLength(0);
});
test("r1 stale admission failure cleanup cannot terminate a replacement queued generation", async () => {
  const f = await fixture(),
    run = await f.ready();
  let signal!: () => void, release!: () => void;
  const reached = new Promise<void>((r) => (signal = r)),
    gate = new Promise<void>((r) => (release = r));
  let paused = false;
  const pool = interceptedPool(async (sql) => {
      if (!paused && sql.startsWith("SELECT id FROM workspaces")) {
        paused = true;
        signal();
        await gate;
      }
    }),
    ai = new AIService(pool, new Map([["codex", f.provider]]));
  (ai as any).metadata = () => {
    throw new DomainError(409, "AI_PRICE_UNAVAILABLE");
  };
  const pending = ai.execute(f.owner.actor.workspaceId, run.id);
  await reached;
  await f.send();
  release();
  await pending;
  const row = (await f.runs()).find((x) => x.id === run.id);
  expect(row.state).toBe("queued");
  expect(row.handling_version).toBe(
    (await f.chat.getConversation(f.owner.actor, f.initial.conversation.id))
      .handling_version,
  );
  expect(
    (
      await db.root.query("SELECT kind FROM scheduler_due WHERE ref_id=$1", [
        run.id,
      ])
    ).rows
      .map((x) => x.kind)
      .sort(),
  ).toEqual(["ai.run", "ai.watchdog"]);
  expect(
    (await f.chat.getConversation(f.owner.actor, f.initial.conversation.id))
      .handling_mode,
  ).toBe("ai_active");
});
test("r1 temporary completion-intent persistence failure stays owned until tick retries", async () => {
  const f = await fixture();
  let reject!: (error: Error) => void;
  const providerPending = new Promise<never>((_, r) => (reject = r));
  f.behavior(() => providerPending);
  let unavailable = false;
  const pool = interceptedPool(async (sql) => {
      if (
        unavailable &&
        sql.includes("'ai.finish'") &&
        sql.startsWith("INSERT INTO scheduler_due")
      )
        throw new Error("completion persistence outage");
    }),
    ai = new AIService(pool, new Map([["codex", f.provider]]));
  const run = await f.ready();
  await db.root.query(
    "UPDATE ai_runs SET deadline_at=now()+interval'150 milliseconds' WHERE id=$1",
    [run.id],
  );
  await ai.execute(f.owner.actor.workspaceId, run.id);
  unavailable = true;
  reject(new Error("late reject"));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.all((ai as any).lateSettlements);
  expect((ai as any).generationCompletions.size).toBe(1);
  expect(
    (
      await db.root.query("SELECT 1 FROM ai_execution_slots WHERE run_id=$1", [
        run.id,
      ])
    ).rows,
  ).toHaveLength(1);
  unavailable = false;
  await ai.tick(db.jobs);
  await ai.stop();
  expect((ai as any).generationCompletions.size).toBe(0);
  expect(
    (
      await db.root.query("SELECT 1 FROM ai_execution_slots WHERE run_id=$1", [
        run.id,
      ])
    ).rows,
  ).toHaveLength(0);
});

test("r3 normal provider completion survives a failed terminal transaction without retaining an unfinished slot", async () => {
  const f = await fixture();
  let failTerminal = true;
  const pool = interceptedPool(async (sql) => {
      if (failTerminal && sql.startsWith("UPDATE ai_runs SET state=$2,answer="))
        throw new Error("terminal persistence outage");
    }),
    ai = new AIService(pool, new Map([["codex", f.provider]]));
  const run = await f.ready();
  await expect(ai.execute(f.owner.actor.workspaceId, run.id)).rejects.toThrow(
    "terminal persistence outage",
  );
  const row = (await f.runs()).find((x) => x.id === run.id);
  expect(f.calls()).toBe(1);
  expect(row.generation_finished_at).not.toBeNull();
  expect(
    (
      await db.root.query("SELECT 1 FROM ai_execution_slots WHERE run_id=$1", [
        run.id,
      ])
    ).rows,
  ).toHaveLength(0);
  expect(
    (
      await f.chat.getMessages(f.visitor, f.initial.conversation.id)
    ).items.filter((x) => x.sender_kind === "ai"),
  ).toHaveLength(0);
  failTerminal = false;
  await db.root.query(
    "UPDATE ai_runs SET deadline_at=now()-interval'1 second' WHERE id=$1",
    [run.id],
  );
  await ai.expire(f.owner.actor.workspaceId);
  const current = await f.chat.getConversation(
    f.owner.actor,
    f.initial.conversation.id,
  );
  await ai.resume(f.owner.actor, current.id, current.version);
  await f.send();
  await ai.execute(f.owner.actor.workspaceId, (await f.ready()).id);
  expect(f.calls()).toBe(2);
});
test("r3 explicit over-bound autonomous usage prevents public success and preserves unknown financial hold", async () => {
  const f = await fixture();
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
  const provider = {
    ...f.provider,
    metadata: () => ({
      accounting: "priced" as const,
      bounded: true as const,
      price,
      funding: "selfhosted" as const,
      embeddings: false as const,
      usageLookup: false,
    }),
  };
  f.behavior(async (input) => ({
    answer: "Supported but over-bound",
    citation_ids: input.sources.map((x) => x.id),
    handoff: false,
    usage: {
      input_tokens: 1001,
      output_tokens: 10,
      reasoning_tokens: 0,
      attempts: 1,
    },
  }));
  const ai = new AIService(db.pool, new Map([["codex", provider]]));
  await ai.configureBudget(f.owner.actor, null, {
    funding: "selfhosted",
    daily_limit_micros: "2000",
    monthly_limit_micros: "2000",
    expected_version: 0,
  });
  const run = await f.ready();
  await ai.execute(f.owner.actor.workspaceId, run.id);
  expect(
    (
      await f.chat.getMessages(f.visitor, f.initial.conversation.id)
    ).items.filter((x) => x.sender_kind === "ai"),
  ).toHaveLength(0);
  expect(
    (await f.chat.getConversation(f.owner.actor, f.initial.conversation.id))
      .handling_mode,
  ).toBe("human_queue");
  expect((await f.runs()).find((x) => x.id === run.id)).toMatchObject({
    answer: null,
    error_code: "USAGE_BOUND_EXCEEDED",
  });
  expect(
    (
      await db.root.query("SELECT state FROM ai_call_ledger WHERE run_id=$1", [
        run.id,
      ])
    ).rows[0].state,
  ).toBe("unknown");
  expect(
    (
      await db.root.query(
        "SELECT state FROM ai_usage_reservations WHERE run_id=$1",
        [run.id],
      )
    ).rows[0].state,
  ).toBe("unknown");
  expect(
    (
      await db.root.query(
        "SELECT reserved_micros,spent_micros FROM budget_accounts WHERE workspace_id=$1",
        [f.owner.actor.workspaceId],
      )
    ).rows,
  ).toEqual([
    { reserved_micros: "1100", spent_micros: "0" },
    { reserved_micros: "1100", spent_micros: "0" },
  ]);
});
