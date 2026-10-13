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
const actual = {
  input_tokens: 10,
  output_tokens: 5,
  reasoning_tokens: 0,
  attempts: 1,
};
function provider(generate: AIProvider["generate"]): AIProvider {
  return { generate };
}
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
async function fixture(provider: AIProvider, monetary = true) {
  const db = attachmentDatabase();
  await db.start();
  const owner = await db.member(),
    sites = new WorkspacesService(db.pool);
  const site = await sites.createSite(owner.actor, {
    name: "Disabled",
    origin: "http://disabled.test",
  });
  const visitors = new VisitorService(db.pool, db.auth, db.config);
  const session = await visitors.createSession(
    site.public_key,
    "http://disabled.test",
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
  return { db, owner, site, ai, initial, visitor };
}
async function balances(f: Awaited<ReturnType<typeof fixture>>) {
  return (
    await f.db.root.query(
      "SELECT reserved_micros,spent_micros FROM budget_accounts WHERE workspace_id=$1 ORDER BY id",
      [f.owner.actor.workspaceId],
    )
  ).rows;
}
async function tenantPayload(
  f: Awaited<ReturnType<typeof fixture>>,
  id: string,
) {
  return withTenant(f.db.pool, f.owner.actor.workspaceId, (tx) =>
    tx.query(
      "SELECT answer,citation_ids,selected_text,runtime_config FROM ai_runs WHERE id=$1",
      [id],
    ),
  );
}

test("disabled publication hides payload, suppresses get, and settles confirmed usage once", async () => {
  let calls = 0;
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(
    priced(async (input) => {
      calls++;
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
  );
  try {
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    const viewed = await f.ai.get(f.owner.actor, run.id);
    expect(Object.keys(viewed).sort()).toEqual(
      [
        "answer",
        "citation_ids",
        "citations",
        "created_at",
        "error_code",
        "execution_kind",
        "finished_at",
        "id",
        "state",
        "usage_state",
      ].sort(),
    );
    expect(viewed).toMatchObject({
      state: "suppressed",
      answer: null,
      citation_ids: [],
      citations: [],
    });
    expect(viewed).not.toHaveProperty("requested_by");
    expect(viewed).not.toHaveProperty("conversation_id");
    expect(viewed).not.toHaveProperty("site_id");
    expect(viewed).not.toHaveProperty("selected_text");
    expect(typeof f.owner.actor.userId).toBe("string");
    expect(await tenantPayload(f, run.id)).toMatchObject({ rowCount: 0 });
    const stored = (
      await f.db.root.query(
        "SELECT state,answer,citation_ids FROM ai_runs WHERE id=$1",
        [run.id],
      )
    ).rows[0];
    expect(stored).toMatchObject({
      state: "suppressed",
      answer: null,
      citation_ids: [],
    });
    expect(await balances(f)).toEqual([
      { reserved_micros: "0", spent_micros: "15" },
      { reserved_micros: "0", spent_micros: "15" },
    ]);
    const lease = (
      await f.db.root.query("SELECT effect_lease FROM ai_runs WHERE id=$1", [
        run.id,
      ])
    ).rows[0].effect_lease;
    await withTenant(f.db.pool, f.owner.actor.workspaceId, (tx) =>
      tx.query(
        "SELECT privacy_ai_disabled_completion($1,$2,'settle',$3,NULL,true,NULL)",
        [run.id, lease, actual],
      ),
    );
    await f.ai.reconcileUsage(f.owner.actor.workspaceId, run.id);
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    expect(calls).toBe(1);
    expect(await balances(f)).toEqual([
      { reserved_micros: "0", spent_micros: "15" },
      { reserved_micros: "0", spent_micros: "15" },
    ]);
    for (const stale of [null, randomUUID()]) {
      const ok = await withTenant(f.db.pool, f.owner.actor.workspaceId, (tx) =>
        tx.query(
          "SELECT privacy_ai_disabled_completion($1,$2,'settle',$3,NULL,true,NULL) AS ok",
          [run.id, stale, actual],
        ),
      );
      expect(ok.rows[0].ok).toBe(false);
    }
    const foreign = await f.db.member();
    await expect(f.ai.get(foreign.actor, run.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const crossed = await withTenant(
      f.db.pool,
      foreign.actor.workspaceId,
      (tx) =>
        tx.query(
          "SELECT privacy_ai_disabled_completion($1,$2,'settle',$3,NULL,true,NULL) AS ok",
          [
            run.id,
            lease,
            {
              input_tokens: 1,
              output_tokens: 1,
              reasoning_tokens: 0,
              attempts: 1,
            },
          ],
        ),
    );
    expect(crossed.rows[0].ok).toBe(false);
    expect(await balances(f)).toEqual([
      { reserved_micros: "0", spent_micros: "15" },
      { reserved_micros: "0", spent_micros: "15" },
    ]);
    await f.db.root.query("UPDATE sites SET state='active' WHERE id=$1", [
      f.site.id,
    ]);
    expect(await f.ai.get(f.owner.actor, run.id)).toMatchObject({
      state: "suppressed",
      answer: null,
    });
  } finally {
    await f.ai.stop();
    await f.db.stop();
  }
});

test("unknown completion on a disabled site keeps the reserve", async () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(
    priced(async () => {
      await f.db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
        f.site.id,
      ]);
      throw new Error("provider failed after disable");
    }),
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
      citation_ids: [],
    });
    expect(
      (
        await f.db.root.query(
          "SELECT kind,state FROM ai_usage_intents WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].kind,
    ).toBe("unknown");
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM ai_usage_reservations WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].state,
    ).toBe("unknown");
    expect(await balances(f)).toEqual([
      { reserved_micros: "1100", spent_micros: "0" },
      { reserved_micros: "1100", spent_micros: "0" },
    ]);
  } finally {
    await f.ai.stop();
    await f.db.stop();
  }
});

test("erasure and a retention range stay NOT_FOUND and do not restore a body", async () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(
    priced(async (input) => ({
      answer: "Stored while active",
      citation_ids: [input.sources[0]!.id],
      handoff: false,
      usage: actual,
    })),
  );
  try {
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    expect((await f.ai.get(f.owner.actor, run.id)).answer).toBe(
      "Stored while active",
    );
    await f.db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
      f.site.id,
    ]);
    expect(await f.ai.get(f.owner.actor, run.id)).toMatchObject({
      state: "suppressed",
      answer: null,
      citation_ids: [],
    });
    expect(
      (
        await f.db.root.query("SELECT answer FROM ai_runs WHERE id=$1", [
          run.id,
        ])
      ).rows[0].answer,
    ).toBe("Stored while active");
    await f.db.root.query(
      "INSERT INTO privacy_jobs(workspace_id,subject_kind,subject_id,cutoff,through_seq,intent) VALUES($1,'range',$2,now()+interval '1 day',9223372036854775807,'{}')",
      [f.owner.actor.workspaceId, f.initial.conversation.id],
    );
    await f.db.root.query("UPDATE sites SET state='active' WHERE id=$1", [
      f.site.id,
    ]);
    await expect(f.ai.get(f.owner.actor, run.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await tenantPayload(f, run.id)).toMatchObject({ rowCount: 0 });
    await f.db.root.query("DELETE FROM privacy_jobs WHERE workspace_id=$1", [
      f.owner.actor.workspaceId,
    ]);
    await f.db.root.query("UPDATE visitors SET deleted_at=now() WHERE id=$1", [
      f.visitor.visitorId,
    ]);
    await expect(f.ai.get(f.owner.actor, run.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await f.db.root.query("UPDATE visitors SET deleted_at=NULL WHERE id=$1", [
      f.visitor.visitorId,
    ]);
    await f.db.root.query(
      "UPDATE workspaces SET lifecycle='deleting' WHERE id=$1",
      [f.owner.actor.workspaceId],
    );
    await expect(f.ai.get(f.owner.actor, run.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await f.db.root.query(
      "UPDATE workspaces SET lifecycle='active' WHERE id=$1",
      [f.owner.actor.workspaceId],
    );
    await f.db.root.query("UPDATE sites SET state='deleting' WHERE id=$1", [
      f.site.id,
    ]);
    await expect(f.ai.get(f.owner.actor, run.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(
      (
        await f.db.root.query("SELECT answer FROM ai_runs WHERE id=$1", [
          run.id,
        ])
      ).rows[0].answer,
    ).toBe("Stored while active");
  } finally {
    await f.ai.stop();
    await f.db.stop();
  }
});

async function completion(
  f: Awaited<ReturnType<typeof fixture>>,
  id: string,
  lease: string | null,
  kind: string | null,
  payload: unknown,
  error: string | null,
  done: boolean,
  ledger: string | null = null,
) {
  return withTenant(f.db.pool, f.owner.actor.workspaceId, (tx) =>
    tx.query(
      "SELECT privacy_ai_disabled_completion($1,$2,$3,$4,$5,$6,$7) AS ok",
      [id, lease, kind, payload, error, done, ledger],
    ),
  );
}

test("malformed completion, erasure, and an unresolved provider do not terminalize", async () => {
  let finish!: (value: {
    answer: string;
    citation_ids: string[];
    handoff: boolean;
    usage: typeof actual;
  }) => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(
    priced(async (input) => {
      await f.db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
        f.site.id,
      ]);
      entered();
      return new Promise((resolve) => {
        finish = resolve;
      });
    }),
  );
  try {
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    const execution = f.ai.execute(f.owner.actor.workspaceId, run.id);
    await ready;
    const lease = (
      await f.db.root.query("SELECT effect_lease FROM ai_runs WHERE id=$1", [
        run.id,
      ])
    ).rows[0].effect_lease as string;
    const bad = [
      [lease, null, actual, null, true],
      [lease, "settle", { ...actual, input_tokens: null }, null, true],
      [lease, "settle", { ...actual, input_tokens: "10" }, null, true],
      [lease, "settle", { ...actual, output_tokens: 1.5 }, null, true],
      [lease, "settle", { ...actual, attempts: 9007199254740992 }, null, true],
      [null, "settle", actual, null, true],
      [lease, "settle", actual, null, false],
      [lease, "release", { proof: "OTHER" }, null, true],
      [lease, "release", { proof: "NOT_STARTED" }, "PROVIDER_FAILED", true],
      [lease, "unknown", { reason: null }, null, true],
    ] as const;
    for (const [rowLease, kind, payload, error, done] of bad) {
      expect(
        (await completion(f, run.id, rowLease, kind, payload, error, done))
          .rows[0].ok,
      ).toBe(false);
    }
    await f.db.root.query("UPDATE visitors SET deleted_at=now() WHERE id=$1", [
      f.visitor.visitorId,
    ]);
    expect(
      (await completion(f, run.id, lease, "settle", actual, null, true)).rows[0]
        .ok,
    ).toBe(false);
    await f.db.root.query("UPDATE visitors SET deleted_at=NULL WHERE id=$1", [
      f.visitor.visitorId,
    ]);
    expect(
      (
        await f.db.root.query("SELECT state,answer FROM ai_runs WHERE id=$1", [
          run.id,
        ])
      ).rows[0],
    ).toMatchObject({ state: "running", answer: null });
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int AS n FROM ai_usage_intents WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int AS n FROM ai_execution_slots WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].n,
    ).toBe(1);
    finish({
      answer: "Must stay hidden",
      citation_ids: [],
      handoff: false,
      usage: actual,
    });
    await execution;
    expect(await balances(f)).toEqual([
      { reserved_micros: "0", spent_micros: "15" },
      { reserved_micros: "0", spent_micros: "15" },
    ]);
  } finally {
    finish?.({
      answer: "x",
      citation_ids: [],
      handoff: true,
      usage: actual,
    });
    await f.ai.stop();
    await f.db.stop();
  }
});

test("an applied unknown intent can settle once after the provider confirms usage", async () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(
    priced(async () => {
      await f.db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
        f.site.id,
      ]);
      throw new Error("provider failed after disable");
    }),
  );
  try {
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    expect(
      (
        await f.db.root.query(
          "SELECT kind,state FROM ai_usage_intents WHERE run_id=$1",
          [run.id],
        )
      ).rows[0],
    ).toEqual({ kind: "unknown", state: "applied" });
    const lease = (
      await f.db.root.query("SELECT effect_lease FROM ai_runs WHERE id=$1", [
        run.id,
      ])
    ).rows[0].effect_lease;
    expect(
      (await completion(f, run.id, lease, "settle", actual, null, true)).rows[0]
        .ok,
    ).toBe(true);
    await f.ai.reconcileUsage(f.owner.actor.workspaceId, run.id);
    await f.ai.reconcileUsage(f.owner.actor.workspaceId, run.id);
    expect(await balances(f)).toEqual([
      { reserved_micros: "0", spent_micros: "15" },
      { reserved_micros: "0", spent_micros: "15" },
    ]);
  } finally {
    await f.ai.stop();
    await f.db.stop();
  }
});

test("BUSY after disable releases the hold and a bare disable does not", async () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(
    priced(async () => {
      await f.db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
        f.site.id,
      ]);
      throw new AIProviderError("BUSY");
    }),
  );
  try {
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    expect(
      (
        await f.db.root.query(
          "SELECT kind,payload FROM ai_usage_intents WHERE run_id=$1",
          [run.id],
        )
      ).rows[0],
    ).toMatchObject({ kind: "release", payload: { proof: "NOT_STARTED" } });
    expect(await balances(f)).toEqual([
      { reserved_micros: "0", spent_micros: "0" },
      { reserved_micros: "0", spent_micros: "0" },
    ]);
  } finally {
    await f.ai.stop();
    await f.db.stop();
  }
});

test("unpriced disabled completion consumes a success and keeps a failure unknown", async () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(
    provider(async (input) => {
      await f.db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
        f.site.id,
      ]);
      return {
        answer: "hidden",
        citation_ids: [input.sources[0]!.id],
        handoff: false,
      };
    }),
    false,
  );
  try {
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM ai_call_ledger WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].state,
    ).toBe("used");
    expect((await f.ai.get(f.owner.actor, run.id)).answer).toBeNull();
    const lease = (
      await f.db.root.query("SELECT effect_lease FROM ai_runs WHERE id=$1", [
        run.id,
      ])
    ).rows[0].effect_lease;
    expect(
      (
        await completion(
          f,
          run.id,
          lease,
          "release",
          { proof: "NOT_STARTED" },
          null,
          true,
          "released",
        )
      ).rows[0].ok,
    ).toBe(true);
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM ai_call_ledger WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].state,
    ).toBe("used");
  } finally {
    await f.ai.stop();
    await f.db.stop();
  }
  f = await fixture(
    provider(async () => {
      await f.db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
        f.site.id,
      ]);
      throw new Error("copilot failed");
    }),
    false,
  );
  try {
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM ai_call_ledger WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].state,
    ).toBe("unknown");
  } finally {
    await f.ai.stop();
    await f.db.stop();
  }
});

test("an unresolved provider timeout keeps the execution slot until the promise settles", async () => {
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const gates: ReturnType<typeof setTimeout>[] = [];
  function bound<T>(work: Promise<T>) {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout gate")), 5000);
      gates.push(timer);
    });
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
  }
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(
    provider(async (input) => {
      entered();
      await f.db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
        f.site.id,
      ]);
      await released;
      return {
        answer: "late",
        citation_ids: [input.sources[0]!.id],
        handoff: false,
      };
    }),
    false,
  );
  let execution: Promise<unknown> | undefined;
  try {
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    await f.db.root.query(
      "UPDATE ai_runs SET deadline_at=now()+interval '2 seconds' WHERE id=$1",
      [run.id],
    );
    execution = f.ai.execute(f.owner.actor.workspaceId, run.id);
    expect(
      await bound(
        Promise.race([ready.then(() => true), execution.then(() => false)]),
      ),
    ).toBe(true);
    await bound(execution);
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int AS n FROM ai_execution_slots WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].n,
    ).toBe(1);
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM ai_call_ledger WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].state,
    ).toBe("reserved");
    const lease = (
      await f.db.root.query("SELECT effect_lease FROM ai_runs WHERE id=$1", [
        run.id,
      ])
    ).rows[0].effect_lease;
    expect(
      (
        await completion(
          f,
          run.id,
          lease,
          "unknown",
          { reason: "PROVIDER_FAILED" },
          "PROVIDER_FAILED",
          true,
          "released",
        )
      ).rows[0].ok,
    ).toBe(false);
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM ai_call_ledger WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].state,
    ).toBe("reserved");
    release();
    await expect
      .poll(
        async () =>
          (
            await f.db.root.query(
              "SELECT state FROM ai_call_ledger WHERE run_id=$1",
              [run.id],
            )
          ).rows[0].state,
        { timeout: 2000 },
      )
      .toBe("used");
    expect(
      (
        await f.db.root.query(
          "SELECT count(*)::int AS n FROM ai_execution_slots WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].n,
    ).toBe(0);
    expect((await f.ai.get(f.owner.actor, run.id)).answer).toBeNull();
  } finally {
    release();
    for (const timer of gates) clearTimeout(timer);
    await bound(execution?.catch(() => undefined) ?? Promise.resolve()).catch(
      () => undefined,
    );
    for (const timer of gates) clearTimeout(timer);
    await f.ai.stop();
    await f.db.stop();
  }
});

test("an unpriced run that never calls the provider releases the ledger", async () => {
  let calls = 0;
  const f = await fixture(
    provider(async (input) => {
      calls++;
      return {
        answer: "should not run",
        citation_ids: [input.sources[0]!.id],
        handoff: false,
      };
    }),
    false,
  );
  try {
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    await f.db.root.query(
      "UPDATE ai_runs SET deadline_at=now()-interval '1 second' WHERE id=$1",
      [run.id],
    );
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    expect(calls).toBe(0);
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM ai_call_ledger WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].state,
    ).toBe("released");
  } finally {
    await f.ai.stop();
    await f.db.stop();
  }
});

test("an owner lists and resolves one disabled unpriced unknown", async () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(
    provider(async () => {
      await f.db.root.query("UPDATE sites SET state='disabled' WHERE id=$1", [
        f.site.id,
      ]);
      throw new Error("copilot failed");
    }),
    false,
  );
  const ack = {
    actual: null,
    proof: "ACKNOWLEDGED_DUPLICATE_COST_RISK" as const,
    reason: "publication disabled",
    acknowledge_duplicate_cost_risk: true as const,
  };
  try {
    const run = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    await f.ai.execute(f.owner.actor.workspaceId, run.id);
    const listed = await f.ai.usage(f.owner.actor);
    expect(listed.unresolved).toEqual([
      expect.objectContaining({
        id: run.id,
        site_id: f.site.id,
        error_code: "PROVIDER_FAILED",
        funding: null,
        usage_state: null,
      }),
    ]);
    expect(JSON.stringify(listed.unresolved)).not.toContain("answer");
    const agent = await f.db.member("agent", f.owner.actor.workspaceId);
    expect((await f.ai.usage(agent.actor)).unresolved).toEqual([]);
    await expect(
      f.ai.resolveUnknown(agent.actor, run.id, ack),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const foreign = await f.db.member();
    await expect(
      f.ai.resolveUnknown(foreign.actor, run.id, ack),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      f.ai.resolveUnknown(f.owner.actor, run.id, ack),
    ).resolves.toEqual({ resolved: true });
    await expect(
      f.ai.resolveUnknown(f.owner.actor, run.id, ack),
    ).resolves.toEqual({ resolved: true });
    await expect(
      f.ai.resolveUnknown(f.owner.actor, run.id, {
        ...ack,
        reason: "different reason",
      }),
    ).rejects.toMatchObject({ code: "USAGE_RESERVATION_CONFLICT" });
    expect((await f.ai.usage(f.owner.actor)).unresolved).toEqual([]);
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM ai_call_ledger WHERE run_id=$1",
          [run.id],
        )
      ).rows[0].state,
    ).toBe("released");
    await f.db.root.query("UPDATE sites SET state='active' WHERE id=$1", [
      f.site.id,
    ]);
    const hidden = await f.ai.request(
      f.owner.actor,
      f.initial.conversation.id,
      randomUUID(),
    );
    await f.ai.execute(f.owner.actor.workspaceId, hidden.id);
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM ai_call_ledger WHERE run_id=$1",
          [hidden.id],
        )
      ).rows[0].state,
    ).toBe("unknown");
    await f.db.root.query("UPDATE visitors SET deleted_at=now() WHERE id=$1", [
      f.visitor.visitorId,
    ]);
    expect(
      (await f.ai.usage(f.owner.actor)).unresolved.some(
        (row: { id: string }) => row.id === hidden.id,
      ),
    ).toBe(false);
    await expect(
      f.ai.resolveUnknown(f.owner.actor, hidden.id, ack),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      (
        await f.db.root.query(
          "SELECT state FROM ai_call_ledger WHERE run_id=$1",
          [hidden.id],
        )
      ).rows[0].state,
    ).toBe("unknown");
  } finally {
    await f.ai.stop();
    await f.db.stop();
  }
});
