import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { KnowledgeService } from "../../packages/domain/src/knowledge/service.js";
import { AIService } from "../../packages/domain/src/ai/service.js";
import { UsageBudgetService } from "../../packages/domain/src/ai/budget.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import {
  AIProviderError,
  type AIProvider,
} from "../../packages/domain/src/ports/ai-provider.js";

const price = {
  provider: "synthetic",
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
async function fixture(provider: AIProvider, monetary = false) {
  const db = attachmentDatabase();
  await db.start();
  const owner = await db.member(),
    sites = new WorkspacesService(db.pool);
  const site = await sites.createSite(owner.actor, {
    name: "Accounting",
    origin: "http://accounting.test",
  });
  const visitors = new VisitorService(db.pool, db.auth, db.config);
  const session = await visitors.createSession(
    site.public_key,
    "http://accounting.test",
  );
  const visitor = await visitors.authenticate(session.token),
    chat = new ConversationsService(db.pool);
  const initial = await chat.createConversation(
    visitor,
    {
      first_message: {
        client_message_id: randomUUID(),
        body: "Support hours?",
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  await new KnowledgeService(db.pool).save(owner.actor, site.id, {
    title: "Support",
    body: "Support hours are 09:00–17:00 UTC.",
    published: true,
  });
  const ai = new AIService(
    db.pool,
    new Map([[monetary ? "synthetic" : "codex", provider]]),
  );
  if (monetary)
    await withTenant(db.pool, owner.actor.workspaceId, (tx) =>
      new UsageBudgetService().configureLocalPolicy(tx, owner.actor, null, {
        funding: "selfhosted",
        daily_limit_micros: "2000",
        monthly_limit_micros: "2000",
        expected_version: 0,
      }),
    );
  await ai.configure(owner.actor, site.id, {
    provider: monetary ? "synthetic" : "codex",
    enabled: true,
    call_limit: 50,
  });
  return { db, owner, site, ai, initial };
}

test("dedicated SaaS provider is available only to its server-bound workspace", async () => {
  const db = attachmentDatabase();
  await db.start();
  try {
    const owner = await db.member(),
      foreign = await db.member(),
      sites = new WorkspacesService(db.pool);
    const ownSite = await sites.createSite(owner.actor, {
      name: "Own",
      origin: "http://own.test",
    });
    const foreignSite = await sites.createSite(foreign.actor, {
      name: "Foreign",
      origin: "http://foreign.test",
    });
    const provider: AIProvider = {
      async generate() {
        throw new Error("never called");
      },
    };
    const ai = new AIService(
      db.pool,
      new Map([
        [`${owner.actor.workspaceId}:codex`, provider],
        ["grok", provider],
      ]),
      "saas",
    );
    await expect(
      ai.configure(owner.actor, ownSite.id, {
        provider: "codex",
        enabled: true,
        call_limit: 10,
      }),
    ).resolves.toBeTruthy();
    await expect(
      ai.configure(foreign.actor, foreignSite.id, {
        provider: "codex",
        enabled: true,
        call_limit: 10,
      }),
    ).rejects.toMatchObject({ code: "AI_PROVIDER_UNAVAILABLE" });
    await expect(
      ai.configure(owner.actor, ownSite.id, {
        provider: "grok",
        enabled: true,
        call_limit: 10,
      }),
    ).rejects.toMatchObject({ code: "AI_PROVIDER_UNAVAILABLE" });
    expect(
      (await ai.settings(owner.actor, ownSite.id)).available_providers,
    ).toEqual(["codex"]);
    expect(
      (await ai.settings(foreign.actor, foreignSite.id)).available_providers,
    ).toEqual([]);
  } finally {
    await db.stop();
  }
});

test("a bounded synthetic provider reserves before its effect and settles exact actual usage once", async () => {
  let f: Awaited<ReturnType<typeof fixture>>,
    called = 0;
  f = await fixture(
    {
      metadata() {
        return {
          accounting: "priced",
          bounded: true,
          price,
          funding: "selfhosted",
          embeddings: false,
          usageLookup: false,
        };
      },
      async generate(input) {
        called++;
        const rows = (
          await f.db.root.query(
            "SELECT reserved_micros FROM budget_accounts WHERE workspace_id=$1",
            [f.owner.actor.workspaceId],
          )
        ).rows;
        expect(rows).toHaveLength(2);
        expect(rows.every((x) => x.reserved_micros === "1100")).toBe(true);
        return {
          answer: "09:00–17:00 UTC",
          citation_ids: [input.sources[0]!.id],
          handoff: false,
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            reasoning_tokens: 0,
            attempts: 1,
          },
        };
      },
    },
    true,
  );
  try {
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    expect(called).toBe(1);
    expect((await f.ai.get(f.owner.actor, run.id)).state).toBe("succeeded");
    const rows = (
      await f.db.root.query(
        "SELECT reserved_micros,spent_micros FROM budget_accounts WHERE workspace_id=$1",
        [f.owner.actor.workspaceId],
      )
    ).rows;
    expect(rows).toEqual([
      { reserved_micros: "0", spent_micros: "15" },
      { reserved_micros: "0", spent_micros: "15" },
    ]);
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM ai_usage_reservations WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].state,
    ).toBe("settled");
  } finally {
    await f.ai.stop();
    await f.db.stop();
  }
});

const actual = {
  input_tokens: 10,
  output_tokens: 5,
  reasoning_tokens: 0,
  attempts: 1,
};
function priced(generate: AIProvider["generate"]): AIProvider {
  return {
    metadata() {
      return {
        accounting: "priced",
        bounded: true,
        price,
        funding: "selfhosted",
        embeddings: false,
        usageLookup: false,
      };
    },
    generate,
  };
}
async function balances(f: Awaited<ReturnType<typeof fixture>>) {
  return (
    await f.db.root.query(
      "SELECT reserved_micros,spent_micros FROM budget_accounts WHERE workspace_id=$1 ORDER BY id",
      [f.owner.actor.workspaceId],
    )
  ).rows;
}

async function accountingState(
  f: Awaited<ReturnType<typeof fixture>>,
  id: string,
) {
  return (
    await f.db.root.query(
      "SELECT c.state AS call_state,r.state AS usage_state,i.kind,i.state AS intent_state,(SELECT count(*)::int FROM usage_ledger WHERE run_id=$1 AND kind IN('settle','release','adjust')) AS terminals FROM ai_call_ledger c JOIN ai_usage_reservations r ON r.run_id=c.run_id JOIN ai_usage_intents i ON i.run_id=c.run_id WHERE c.run_id=$1",
      [id],
    )
  ).rows[0];
}
async function expectPendingHold(
  f: Awaited<ReturnType<typeof fixture>>,
  id: string,
  state: "reserved" | "unknown",
  kind: "settle" | "release",
) {
  expect(await accountingState(f, id)).toEqual({
    call_state: state,
    usage_state: state,
    kind,
    intent_state: "pending",
    terminals: 0,
  });
  expect(await balances(f)).toEqual([
    { reserved_micros: "1100", spent_micros: "0" },
    { reserved_micros: "1100", spent_micros: "0" },
  ]);
  expect((await f.ai.settings(f.owner.actor, f.site.id)).pending_unknown).toBe(
    1,
  );
  expect(await f.ai.usage(f.owner.actor)).toMatchObject({
    counts: [{ state, count: 1 }],
    pending_limit: 5,
  });
}
async function expectApplied(
  f: Awaited<ReturnType<typeof fixture>>,
  id: string,
  kind: "settle" | "release",
) {
  expect(await accountingState(f, id)).toEqual({
    call_state: kind === "settle" ? "used" : "released",
    usage_state: kind === "settle" ? "settled" : "released",
    kind,
    intent_state: "applied",
    terminals: 2,
  });
  expect((await f.ai.settings(f.owner.actor, f.site.id)).pending_unknown).toBe(
    0,
  );
  expect((await f.ai.usage(f.owner.actor)).unresolved).toHaveLength(0);
}

test.each([undefined, { ...actual, input_tokens: 1001 }])(
  "valid draft survives missing or over-bound usage while financial hold stays unknown (%j)",
  async (usage) => {
    let calls = 0;
    const f = await fixture(
      priced(async (input) => {
        calls++;
        return {
          answer: "Support",
          citation_ids: [input.sources[0]!.id],
          handoff: false,
          usage,
        };
      }),
      true,
    );
    try {
      const run = await f.ai.request(
        f.owner.actor,
        f.initial.conversation.id,
        randomUUID(),
      );
      await f.ai.execute(f.owner.actor.workspaceId, run.id);
      await f.ai.execute(f.owner.actor.workspaceId, run.id);
      const result = await f.ai.get(f.owner.actor, run.id);
      expect(result).toMatchObject({
        state: "succeeded",
        answer: "Support",
        usage_state: "unknown",
      });
      expect(result.citation_ids).toHaveLength(1);
      expect(
        (
          await f.db.root.query(
            "SELECT state FROM ai_call_ledger WHERE run_id=$1",
            [run.id],
          )
        ).rows[0].state,
      ).toBe("unknown");
      expect(calls).toBe(1);
      expect(await balances(f)).toEqual([
        { reserved_micros: "1100", spent_micros: "0" },
        { reserved_micros: "1100", spent_micros: "0" },
      ]);
      expect(
        (
          await f.db.root.query(
            "SELECT state FROM ai_usage_reservations WHERE run_id=$1",
            [run.id],
          )
        ).rows[0].state,
      ).toBe("unknown");
    } finally {
      await f.ai.stop();
      await f.db.stop();
    }
  },
);

test.each([undefined, actual])(
  "invalid draft stays hidden with financial usage %j",
  async (usage) => {
    const f = await fixture(
      priced(async () => ({
        answer: "Uncited answer",
        citation_ids: [],
        handoff: false,
        usage,
      })),
      true,
    );
    try {
      const run = await f.ai.request(
        f.owner.actor,
        f.initial.conversation.id,
        randomUUID(),
      );
      await f.ai.execute(f.owner.actor.workspaceId, run.id);
      expect(await f.ai.get(f.owner.actor, run.id)).toMatchObject({
        state: "unknown",
        answer: null,
        error_code: "INVALID_OUTPUT",
        usage_state: usage ? "settled" : "unknown",
        citation_ids: [],
      });
      expect(await balances(f)).toEqual([
        {
          reserved_micros: usage ? "0" : "1100",
          spent_micros: usage ? "15" : "0",
        },
        {
          reserved_micros: usage ? "0" : "1100",
          spent_micros: usage ? "15" : "0",
        },
      ]);
      expect(
        (
          await f.db.root.query(
            "SELECT state FROM ai_call_ledger WHERE run_id=$1",
            [run.id],
          )
        ).rows[0].state,
      ).toBe(usage ? "used" : "unknown");
      expect((await f.ai.usage(f.owner.actor)).unresolved).toHaveLength(
        usage ? 0 : 1,
      );
      expect(
        (await f.ai.settings(f.owner.actor, f.site.id)).pending_unknown,
      ).toBe(usage ? 0 : 1);
    } finally {
      await f.ai.stop();
      await f.db.stop();
    }
  },
);

test("disabling publication during inference still settles confirmed provider expense", async () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(
    priced(async (input) => {
      await f.db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
        f.site.id,
      ]);
      return {
        answer: "Must stay hidden",
        citation_ids: [input.sources[0]!.id],
        handoff: false,
        usage: actual,
      };
    }),
    true,
  );
  try {
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    expect(await f.ai.get(f.owner.actor, run.id)).toMatchObject({
      state: "suppressed",
      answer: null,
    });
    expect(await balances(f)).toEqual([
      { reserved_micros: "0", spent_micros: "15" },
      { reserved_micros: "0", spent_micros: "15" },
    ]);
  } finally {
    await f.ai.stop();
    await f.db.stop();
  }
});

test("a committed result survives a failed accounting transaction and replays without regenerating", async () => {
  let calls = 0;
  const f = await fixture(
    priced(async (input) => {
      calls++;
      return {
        answer: "Support",
        citation_ids: [input.sources[0]!.id],
        handoff: false,
        usage: actual,
      };
    }),
    true,
  );
  try {
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    await f.db.root.query(
      "CREATE FUNCTION fixture_settlement_failure() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.spent_micros>OLD.spent_micros THEN RAISE EXCEPTION 'fixture outage';END IF;RETURN NEW;END$$;CREATE TRIGGER fixture_settlement_failure BEFORE UPDATE ON budget_accounts FOR EACH ROW EXECUTE FUNCTION fixture_settlement_failure()",
    );
    await expect(
      f.ai.execute(f.owner.actor.workspaceId, run.id),
    ).rejects.toThrow("fixture outage");
    expect((await f.ai.get(f.owner.actor, run.id)).state).toBe("succeeded");
    expect(
      (
        await f.db.root.query(
          "SELECT kind,state FROM ai_usage_intents WHERE run_id=$1",
          [run.id],
        )
      ).rows[0],
    ).toEqual({ kind: "settle", state: "pending" });
    await expectPendingHold(f, run.id, "reserved", "settle");
    await f.db.root.query(
      "DROP TRIGGER fixture_settlement_failure ON budget_accounts;DROP FUNCTION fixture_settlement_failure()",
    );
    await f.ai.reconcileUsage(f.owner.actor.workspaceId, run.id);
    await f.ai.reconcileUsage(f.owner.actor.workspaceId, run.id);
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    expect(calls).toBe(1);
    await expectApplied(f, run.id, "settle");
    expect(await balances(f)).toEqual([
      { reserved_micros: "0", spent_micros: "15" },
      { reserved_micros: "0", spent_micros: "15" },
    ]);
  } finally {
    await f.ai.stop();
    await f.db.stop();
  }
});

test("a late provider usage report settles the original hold after watchdog timeout without publishing", async () => {
  let calls = 0;
  let finish!: (value: any) => void, entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const f = await fixture(
    priced(async (input) => {
      calls++;
      entered();
      return new Promise((resolve) => {
        finish = () =>
          resolve({
            answer: "Too late",
            citation_ids: [input.sources[0]!.id],
            handoff: false,
            usage: actual,
          });
      });
    }),
    true,
  );
  try {
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    await f.db.root.query(
      "UPDATE ai_runs SET deadline_at=now()+interval '150 milliseconds' WHERE id=$1",
      [run.id],
    );
    const execution = f.ai.execute(f.owner.actor.workspaceId, run.id);
    await ready;
    await execution;
    expect(await balances(f)).toEqual([
      { reserved_micros: "1100", spent_micros: "0" },
      { reserved_micros: "1100", spent_micros: "0" },
    ]);
    await f.db.root.query(
      "CREATE FUNCTION fixture_settlement_failure() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.spent_micros>OLD.spent_micros THEN RAISE EXCEPTION 'fixture outage';END IF;RETURN NEW;END$$;CREATE TRIGGER fixture_settlement_failure BEFORE UPDATE ON budget_accounts FOR EACH ROW EXECUTE FUNCTION fixture_settlement_failure()",
    );
    finish(undefined);
    await expect
      .poll(async () => (await accountingState(f, run.id)).kind, {
        timeout: 2000,
      })
      .toBe("settle");
    await f.ai.stop();
    await expectPendingHold(f, run.id, "unknown", "settle");
    expect((await f.ai.usage(f.owner.actor)).unresolved).toHaveLength(1);
    await f.db.root.query(
      "DROP TRIGGER fixture_settlement_failure ON budget_accounts;DROP FUNCTION fixture_settlement_failure()",
    );
    await f.ai.reconcileUsage(f.owner.actor.workspaceId, run.id);
    await f.ai.reconcileUsage(f.owner.actor.workspaceId, run.id);
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    await expectApplied(f, run.id, "settle");
    expect(calls).toBe(1);
    await expect
      .poll(async () => (await balances(f))[0].spent_micros, { timeout: 2000 })
      .toBe("15");
    expect(await f.ai.get(f.owner.actor, run.id)).toMatchObject({
      state: "suppressed",
      answer: null,
    });
  } finally {
    finish?.(undefined);
    await f.ai.stop();
    await f.db.stop();
  }
});

test("five unknown CLI calls remain capped across sites and calendar rollover; Owner release is auditable and replayable", async () => {
  const f = await fixture({
    async generate() {
      throw new Error("unknown fixture");
    },
  });
  try {
    const runs = [];
    for (let i = 0; i < 5; i++) {
      const run = await f.ai.request(
        f.owner.actor,
        f.initial.conversation.id,
        randomUUID(),
      );
      await f.ai.execute(f.owner.actor.workspaceId, run.id);
      runs.push(run);
    }
    await f.db.root.query(
      "UPDATE ai_call_ledger SET period=(date_trunc('month',now())-interval '1 month')::date WHERE workspace_id=$1",
      [f.owner.actor.workspaceId],
    );
    const otherSite = await new WorkspacesService(f.db.pool).createSite(
      f.owner.actor,
      { name: "Other", origin: "http://other.test" },
    );
    const visitors = new VisitorService(f.db.pool, f.db.auth, f.db.config),
      session = await visitors.createSession(
        otherSite.public_key,
        "http://other.test",
      );
    const conversation = await new ConversationsService(
      f.db.pool,
    ).createConversation(
      await visitors.authenticate(session.token),
      {
        first_message: {
          client_message_id: randomUUID(),
          body: "Question",
          attachment_ids: [],
        },
      },
      randomUUID(),
    );
    await f.ai.configure(f.owner.actor, otherSite.id, {
      provider: "codex",
      enabled: true,
      call_limit: 50,
    });
    await expect(
      f.ai.request(f.owner.actor, conversation.conversation.id, randomUUID()),
    ).rejects.toMatchObject({ code: "AI_PENDING_LIMIT" });
    const correction = {
      actual: null,
      proof: "ACKNOWLEDGED_DUPLICATE_COST_RISK" as const,
      reason: "Verified local fixture; accept duplicate call risk",
      acknowledge_duplicate_cost_risk: true as const,
    };
    await f.ai.resolveUnknown(f.owner.actor, runs[0].id, correction);
    await f.ai.resolveUnknown(f.owner.actor, runs[0].id, correction);
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int AS n FROM audit_events WHERE resource_id=$1 AND action='ai.calls.resolved'",
          [runs[0].id],
        )
      ).rows[0].n,
    ).toBe(1);
    expect((await f.ai.usage(f.owner.actor)).unresolved).toHaveLength(4);
    await expect(
      f.ai.request(f.owner.actor, conversation.conversation.id, randomUUID()),
    ).resolves.toHaveProperty("id");
    await f.db.root.query("UPDATE memberships SET role='admin' WHERE id=$1", [
      f.owner.actor.membershipId,
    ]);
    await expect(
      f.ai.resolveUnknown(f.owner.actor, runs[1].id, correction),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  } finally {
    await f.ai.stop();
    await f.db.stop();
  }
});

test("a changed quote or funding before execution releases a proved unstarted reservation", async () => {
  let changed = false,
    calls = 0;
  const provider = priced(async () => {
    calls++;
    throw new Error("must not run changed price");
  });
  const base = provider.metadata!;
  provider.metadata = () => {
    const metadata = base();
    return metadata.accounting === "priced"
      ? { ...metadata, funding: changed ? "platform" : metadata.funding }
      : metadata;
  };
  const f = await fixture(provider, true);
  try {
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    changed = true;
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    expect(calls).toBe(0);
    expect((await f.ai.get(f.owner.actor, run.id)).state).toBe("suppressed");
    expect(await balances(f)).toEqual([
      { reserved_micros: "0", spent_micros: "0" },
      { reserved_micros: "0", spent_micros: "0" },
    ]);
    expect(
      (
        await f.db.root.query(
          "SELECT state,release_proof FROM ai_usage_reservations WHERE run_id=$1",
          [run.id],
        )
      ).rows[0],
    ).toEqual({ state: "released", release_proof: "NOT_STARTED" });
  } finally {
    await f.ai.stop();
    await f.db.stop();
  }
});

test.each(["suppressed", "no-call", "expired"] as const)(
  "priced %s call stays pending until its financial release commits",
  async (path) => {
    let calls = 0;
    const f = await fixture(
      priced(async () => {
        calls++;
        throw new AIProviderError("AUTH_UNAVAILABLE");
      }),
      true,
    );
    try {
      const run = await f.ai.request(
        f.owner.actor,
        f.initial.conversation.id,
        randomUUID(),
      );
      await f.db.root.query(
        "CREATE FUNCTION fixture_release_failure() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.reserved_micros<OLD.reserved_micros THEN RAISE EXCEPTION 'fixture release outage';END IF;RETURN NEW;END$$;CREATE TRIGGER fixture_release_failure BEFORE UPDATE ON budget_accounts FOR EACH ROW EXECUTE FUNCTION fixture_release_failure()",
      );
      if (path === "suppressed")
        await f.ai.configure(f.owner.actor, f.site.id, {
          provider: "synthetic",
          enabled: false,
          call_limit: 50,
        });
      if (path === "expired") {
        await f.db.root.query(
          "UPDATE ai_runs SET deadline_at=now()-interval '1 second' WHERE id=$1",
          [run.id],
        );
        await f.ai.expire(f.owner.actor.workspaceId);
        await expect(
          f.ai.reconcileUsage(f.owner.actor.workspaceId, run.id),
        ).rejects.toThrow("fixture release outage");
      } else {
        await expect(
          f.ai.execute(f.owner.actor.workspaceId, run.id),
        ).rejects.toThrow("fixture release outage");
      }
      expect(await f.ai.get(f.owner.actor, run.id)).toMatchObject({
        state: path === "no-call" ? "failed" : "suppressed",
        answer: null,
      });
      await expectPendingHold(f, run.id, "reserved", "release");
      await f.db.root.query(
        "DROP TRIGGER fixture_release_failure ON budget_accounts;DROP FUNCTION fixture_release_failure()",
      );
      await f.ai.reconcileUsage(f.owner.actor.workspaceId, run.id);
      await f.ai.reconcileUsage(f.owner.actor.workspaceId, run.id);
      await f.ai.execute(f.owner.actor.workspaceId, run.id);
      await expectApplied(f, run.id, "release");
      expect(calls).toBe(path === "no-call" ? 1 : 0);
      expect(await balances(f)).toEqual([
        { reserved_micros: "0", spent_micros: "0" },
        { reserved_micros: "0", spent_micros: "0" },
      ]);
    } finally {
      await f.ai.stop();
      await f.db.stop();
    }
  },
);

test("an unpriced queued run cannot execute a provider that becomes priced without admission reservation", async () => {
  let nowPriced = false,
    calls = 0;
  const provider: AIProvider = {
    metadata() {
      return nowPriced
        ? {
            accounting: "priced",
            bounded: true,
            price: { ...price, provider: "codex" },
            funding: "selfhosted",
            embeddings: false,
            usageLookup: false,
          }
        : {
            accounting: "unpriced_cli_calls",
            embeddings: false,
            usageLookup: false,
          };
    },
    async generate(input) {
      calls++;
      return {
        answer: "09:00–17:00 UTC",
        citation_ids: [input.sources[0]!.id],
        handoff: false,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          reasoning_tokens: 0,
          attempts: 1,
        },
      };
    },
  };
  const f = await fixture(provider);
  try {
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    nowPriced = true;
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    expect(calls).toBe(0);
    expect((await f.ai.get(f.owner.actor, run.id)).state).toBe("suppressed");
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM ai_call_ledger WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].state,
    ).toBe("released");
    expect(
      (
        await f.db.root.query(
          "SELECT effect_lease,lease_token FROM ai_runs WHERE id=$1",
          [run.id],
        )
      ).rows[0],
    ).toEqual({ effect_lease: null, lease_token: null });
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int n FROM ai_usage_reservations WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int n FROM usage_ledger WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].n,
    ).toBe(0);
  } finally {
    await f.ai.stop();
    await f.db.stop();
  }
});

test.each([
  ["released", "success"],
  ["released", "rejection"],
  ["used", "success"],
  ["used", "rejection"],
] as const)(
  "Owner terminal %s is preserved when the original provider later returns %s",
  async (terminal, outcome) => {
    let enter!: () => void,
      finish!: () => void,
      execution: Promise<void> | undefined;
    const ready = new Promise<void>((resolve) => (enter = resolve)),
      gate = new Promise<void>((resolve) => (finish = resolve));
    const f = await fixture(
      priced(async (input) => {
        enter();
        await gate;
        if (outcome === "rejection")
          throw new Error("Late synthetic provider rejection");
        return {
          answer: "09:00–17:00 UTC",
          citation_ids: [input.sources[0]!.id],
          handoff: false,
          usage: { ...actual, input_tokens: 20 },
        };
      }),
      true,
    );
    try {
      const run = await f.ai.request(
        f.owner.actor,
        f.initial.conversation.id,
        randomUUID(),
      );
      execution = f.ai.execute(f.owner.actor.workspaceId, run.id);
      await ready;
      await f.db.root.query(
        "UPDATE ai_runs SET deadline_at=now()-interval'1 second'WHERE id=$1",
        [run.id],
      );
      await f.ai.expire(f.owner.actor.workspaceId);
      await f.ai.reconcileUsage(f.owner.actor.workspaceId, run.id);
      await f.ai.resolveUnknown(f.owner.actor, run.id, {
        actual: terminal === "used" ? actual : null,
        proof:
          terminal === "used"
            ? "PROVIDER_USAGE"
            : "ACKNOWLEDGED_DUPLICATE_COST_RISK",
        reason: "Trusted Owner independently reconciled pending usage",
        acknowledge_duplicate_cost_risk: true,
      });
      const audits = (
          await f.db.root.query(
            "SELECT action,safe_metadata FROM audit_events WHERE resource_id=$1 ORDER BY id",
            [run.id],
          )
        ).rows,
        financial = await balances(f);
      expect(
        (
          await f.db.root.query(
            "SELECT state FROM ai_call_ledger WHERE run_id=$1",
            [run.id],
          )
        ).rows[0].state,
      ).toBe(terminal);
      finish();
      await execution;
      expect(
        (
          await f.db.root.query(
            "SELECT state FROM ai_call_ledger WHERE run_id=$1",
            [run.id],
          )
        ).rows[0].state,
      ).toBe(terminal);
      expect((await f.ai.usage(f.owner.actor)).unresolved).toHaveLength(0);
      expect(await balances(f)).toEqual(financial);
      expect(
        (
          await f.db.root.query(
            "SELECT action,safe_metadata FROM audit_events WHERE resource_id=$1 ORDER BY id",
            [run.id],
          )
        ).rows,
      ).toEqual(audits);
      expect((await f.ai.get(f.owner.actor, run.id)).answer).toBeNull();
      expect(
        (
          await f.db.root.query(
            "SELECT count(*)::int n FROM ai_usage_intents WHERE run_id=$1 AND state='pending'",
            [run.id],
          )
        ).rows[0].n,
      ).toBe(0);
    } finally {
      finish();
      await execution;
      await f.ai.stop();
      await f.db.stop();
    }
  },
);

test("pending usage selector uses a bounded partial index despite applied history", async () => {
  const f = await fixture({
    async generate() {
      throw new Error("Index fixture never invokes provider");
    },
  });
  try {
    const snapshot = (
      await f.db.root.query(
        "INSERT INTO ai_price_snapshots(workspace_id,provider,model,price_version,snapshot)VALUES($1,$2,$3,$4,$5)RETURNING id",
        [
          f.owner.actor.workspaceId,
          price.provider,
          price.model,
          price.version,
          price,
        ],
      )
    ).rows[0].id;
    await f.db.root.query(
      "WITH runs AS(INSERT INTO ai_runs(workspace_id,site_id,conversation_id,request_key,requested_by,provider,trigger_seq,handling_version,knowledge_version,state)SELECT $1,$2,$3,gen_random_uuid(),$4,'synthetic',1,1,1,'succeeded' FROM generate_series(1,6000)RETURNING id)INSERT INTO ai_usage_reservations(run_id,workspace_id,site_id,funding,price_id,upper_cost_micros,estimate,state)SELECT id,$1,$2,'selfhosted',$5,0,'{}','settled' FROM runs",
      [
        f.owner.actor.workspaceId,
        f.site.id,
        f.initial.conversation.id,
        f.owner.actor.membershipId,
        snapshot,
      ],
    );
    await f.db.root.query(
      "INSERT INTO ai_usage_intents(workspace_id,run_id,kind,payload,state,created_at)SELECT workspace_id,run_id,'unknown','{}','applied',now()-interval'1 day'FROM ai_usage_reservations WHERE workspace_id=$1",
      [f.owner.actor.workspaceId],
    );
    const pending = (
      await f.db.root.query(
        "SELECT run_id FROM ai_usage_reservations WHERE workspace_id=$1 ORDER BY run_id LIMIT 3",
        [f.owner.actor.workspaceId],
      )
    ).rows.map((r) => r.run_id);
    await f.db.root.query(
      "UPDATE ai_usage_intents SET state='pending',created_at=now()WHERE run_id=ANY($1::uuid[])",
      [pending],
    );
    await f.db.root.query("ANALYZE ai_usage_intents");
    const plan = (
      await f.db.root.query(
        "EXPLAIN(FORMAT JSON) SELECT workspace_id,run_id FROM ai_usage_intents WHERE state='pending'ORDER BY created_at,run_id LIMIT 100",
      )
    ).rows[0]["QUERY PLAN"];
    expect(JSON.stringify(plan)).toContain("ai_usage_intents_pending_idx");
    const due = (
      await f.db.jobs.query("SELECT * FROM due_ai_usage_intents(100)")
    ).rows;
    expect(due).toHaveLength(3);
    expect(due.map((r) => r.ref_id).sort()).toEqual(pending.sort());
    expect(
      due.every(
        (r) => Object.keys(r).sort().join(",") === "ref_id,workspace_id",
      ),
    ).toBe(true);
  } finally {
    await f.ai.stop();
    await f.db.stop();
  }
});

test("r3 normal actual usage remains owned across failed terminal persistence and recovers durably after restart", async () => {
  let unavailable = false,
    cleanupUnavailable = false,
    calls = 0;
  const provider = priced(async (input) => {
    calls++;
    unavailable = true;
    return {
      answer: "Supported",
      citation_ids: input.sources.map((x) => x.id),
      handoff: false,
      usage: actual,
    };
  });
  const f = await fixture(provider, true);
  try {
    const pool = {
      connect: async () => {
        const client = await f.db.pool.connect();
        return new Proxy(client, {
          get(target, key) {
            if (key === "query")
              return async (sql: string, args?: unknown[]) => {
                if (
                  unavailable &&
                  (sql.startsWith(
                    "UPDATE ai_runs SET generation_finished_at",
                  ) ||
                    sql.startsWith("UPDATE ai_runs SET state=$2,answer="))
                )
                  throw new Error("completion persistence outage");
                if (
                  cleanupUnavailable &&
                  sql.startsWith("SELECT release_ai_execution")
                )
                  throw new Error("slot cleanup outage");
                return target.query(sql, args);
              };
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    };
    const ai = new AIService(
      pool as typeof f.db.pool,
      new Map([["synthetic", provider]]),
    );
    const run = await ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    await expect(ai.execute(f.owner.actor.workspaceId, run.id)).rejects.toThrow(
      "completion persistence outage",
    );
    expect(calls).toBe(1);
    expect((ai as any).generationCompletions.size).toBe(1);
    unavailable = false;
    cleanupUnavailable = true;
    await ai.tick(f.db.jobs);
    expect(
      (
        await f.db.root.query(
          "SELECT 1 FROM scheduler_due WHERE kind='ai.finish' AND ref_id=$1",
          [run.id],
        )
      ).rows,
    ).toHaveLength(1);
    expect(
      (
        await f.db.root.query(
          "SELECT 1 FROM ai_execution_slots WHERE run_id=$1",
          [run.id],
        )
      ).rows,
    ).toHaveLength(1);
    const restarted = new AIService(
      f.db.pool,
      new Map([["synthetic", provider]]),
    );
    await restarted.tick(f.db.jobs);
    await restarted.stop();
    expect(
      (
        await f.db.root.query(
          "SELECT generation_finished_at FROM ai_runs WHERE id=$1",
          [run.id],
        )
      ).rows[0].generation_finished_at,
    ).not.toBeNull();
    expect(
      (
        await f.db.root.query(
          "SELECT 1 FROM ai_execution_slots WHERE run_id=$1",
          [run.id],
        )
      ).rows,
    ).toHaveLength(0);
    await expectApplied(f, run.id, "settle");
    expect(await balances(f)).toEqual([
      { reserved_micros: "0", spent_micros: "15" },
      { reserved_micros: "0", spent_micros: "15" },
    ]);
    expect(calls).toBe(1);
    expect(
      (
        await f.db.root.query(
          "SELECT 1 FROM messages WHERE conversation_id=$1 AND sender_kind='ai'",
          [f.initial.conversation.id],
        )
      ).rows,
    ).toHaveLength(0);
  } finally {
    await f.db.stop();
  }
});
