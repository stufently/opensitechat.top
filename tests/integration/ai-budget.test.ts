import { beforeAll, afterAll, test, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { UsageBudgetService } from "../../packages/domain/src/ai/budget.js";
import type { PriceSnapshot } from "../../packages/domain/src/ai/pricing.js";
const db = attachmentDatabase(),
  budget = new UsageBudgetService();
beforeAll(() => db.start(), 30000);
afterAll(() => db.stop());
const price: PriceSnapshot = {
  provider: "synthetic",
  model: "bounded",
  version: "v1",
  currency: "USD",
  input_micros_per_million: "1000000",
  output_micros_per_million: "1000000",
  reasoning_micros_per_million: "1000000",
  max_input_tokens: 10,
  max_output_tokens: 10,
  max_reasoning_tokens: 10,
  max_attempts: 1,
  usage_lookup: false,
};
const estimate = {
  price,
  input_tokens: 10,
  output_tokens: 0,
  reasoning_tokens: 0,
  attempts: 1,
};
async function fixture(day = "30", month = "100") {
  const owner = await db.member(),
    site = await new WorkspacesService(db.pool).createSite(owner.actor, {
      name: "Budget",
      origin: "https://budget.test",
    });
  const vs = new VisitorService(db.pool, db.auth, db.config),
    session = await vs.createSession(site.public_key, "https://budget.test"),
    visitor = await vs.authenticate(session.token);
  const conversation = (
    await new ConversationsService(db.pool).createConversation(
      visitor,
      {
        first_message: {
          client_message_id: randomUUID(),
          body: "Question",
          attachment_ids: [],
        },
      },
      randomUUID(),
    )
  ).conversation;
  await withTenant(db.pool, owner.actor.workspaceId, (tx) =>
    budget.configureLocalPolicy(tx, owner.actor, null, {
      funding: "byok",
      daily_limit_micros: day,
      monthly_limit_micros: month,
      expected_version: 0,
    }),
  );
  async function run() {
    return (
      await db.root.query(
        "INSERT INTO ai_runs(workspace_id,site_id,conversation_id,request_key,requested_by,provider,trigger_seq,handling_version,knowledge_version,state)VALUES($1,$2,$3,$4,$5,'synthetic',1,1,1,'succeeded')RETURNING id",
        [
          owner.actor.workspaceId,
          site.id,
          conversation.id,
          randomUUID(),
          owner.actor.membershipId,
        ],
      )
    ).rows[0].id as string;
  }
  async function reserve(id: string, at?: Date) {
    return withTenant(db.pool, owner.actor.workspaceId, async (tx) => {
      const selection = await budget.discoverAccounts(tx, {
          siteId: site.id,
          funding: "byok",
          at,
        }),
        ctx = await budget.lockUsageAccounts(tx, selection.account_ids);
      return budget.reserveUsage(ctx, id, estimate, {
        siteId: site.id,
        funding: "byok",
        policy_version: selection.policy_version,
      });
    });
  }
  async function change(
    id: string,
    fn: (
      ctx: Awaited<ReturnType<typeof budget.lockUsageAccounts>>,
    ) => Promise<void>,
  ) {
    return withTenant(db.pool, owner.actor.workspaceId, async (tx) =>
      fn(
        await budget.lockUsageAccounts(
          tx,
          await budget.reservationAccounts(tx, id),
        ),
      ),
    );
  }
  return { owner, site, run, reserve, change };
}
test("20 parallel reserves obey both account limits; second-account rejection rolls back first", async () => {
  const f = await fixture(),
    ids = await Promise.all(Array.from({ length: 20 }, () => f.run()));
  const results = await Promise.allSettled(ids.map((id) => f.reserve(id)));
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
  const accounts = (
    await db.root.query(
      "SELECT reserved_micros,spent_micros FROM budget_accounts WHERE workspace_id=$1",
      [f.owner.actor.workspaceId],
    )
  ).rows;
  expect(accounts).toHaveLength(2);
  expect(
    accounts.every((a) => a.reserved_micros === "30" && a.spent_micros === "0"),
  ).toBe(true);
  const g = await fixture("100", "5");
  await expect(g.reserve(await g.run())).rejects.toMatchObject({
    code: "AI_BUDGET_EXCEEDED",
  });
  expect(
    (
      await db.root.query(
        "SELECT COALESCE(sum(reserved_micros),0)::text AS n FROM budget_accounts WHERE workspace_id=$1",
        [g.owner.actor.workspaceId],
      )
    ).rows[0].n,
  ).toBe("0");
});
test("reservation replay and duplicate settle create one append-only terminal record per account", async () => {
  const f = await fixture(),
    id = await f.run();
  const a = await f.reserve(id),
    b = await f.reserve(id);
  expect(b).toEqual(a);
  const actual = {
    input_tokens: 3,
    output_tokens: 0,
    reasoning_tokens: 0,
    attempts: 1,
  };
  await f.change(id, (ctx) => budget.settleUsage(ctx, id, actual));
  await f.change(id, (ctx) => budget.settleUsage(ctx, id, actual));
  const rows = (
    await db.root.query(
      "SELECT kind,count(*)::int n FROM usage_ledger WHERE run_id=$1 GROUP BY kind",
      [id],
    )
  ).rows;
  expect(rows).toEqual(
    expect.arrayContaining([
      { kind: "reserve", n: 2 },
      { kind: "settle", n: 2 },
    ]),
  );
  await expect(
    f.change(id, (ctx) =>
      budget.settleUsage(ctx, id, { ...actual, input_tokens: 4 }),
    ),
  ).rejects.toMatchObject({ code: "USAGE_RESERVATION_CONFLICT" });
  await expect(
    withTenant(db.pool, f.owner.actor.workspaceId, (tx) =>
      tx.query("UPDATE usage_ledger SET amount_micros=0 WHERE run_id=$1", [id]),
    ),
  ).rejects.toThrow();
});
test("unknown retains original buckets at UTC rollover; late settle charges original accounts", async () => {
  const f = await fixture("100", "100"),
    id = await f.run(),
    a = await f.reserve(id, new Date("2026-01-31T23:59:59Z"));
  await f.change(id, (ctx) => budget.markUsageUnknown(ctx, id, "TIMEOUT"));
  const later = await f.reserve(
    await f.run(),
    new Date("2026-02-01T00:00:00Z"),
  );
  expect(later.accounts.map((x) => x.account_id).sort()).not.toEqual(
    a.accounts.map((x) => x.account_id).sort(),
  );
  await f.change(id, (ctx) =>
    budget.settleUsage(ctx, id, {
      input_tokens: 2,
      output_tokens: 0,
      reasoning_tokens: 0,
      attempts: 1,
    }),
  );
  expect(
    (
      await db.root.query(
        "SELECT reserved_micros,spent_micros FROM budget_accounts WHERE id=ANY($1::uuid[])",
        [a.accounts.map((x) => x.account_id)],
      )
    ).rows.every((x) => x.reserved_micros === "0" && x.spent_micros === "2"),
  ).toBe(true);
});
test("five unresolved monetary reservations stop sixth and owner correction requires acknowledgment", async () => {
  const f = await fixture("1000", "1000"),
    ids = await Promise.all(Array.from({ length: 6 }, () => f.run()));
  for (const id of ids.slice(0, 5)) {
    await f.reserve(id);
    await f.change(id, (ctx) => budget.markUsageUnknown(ctx, id, "TIMEOUT"));
  }
  await expect(f.reserve(ids[5]!)).rejects.toMatchObject({
    code: "AI_USAGE_PENDING_LIMIT",
  });
  await expect(
    f.change(ids[0]!, (ctx) =>
      budget.resolveLocalUnknown(ctx, f.owner.actor, ids[0]!, {
        actual: null,
        proof: "ACKNOWLEDGED_DUPLICATE_COST_RISK",
        reason: "Operator investigated",
        acknowledge_duplicate_cost_risk: false as true,
      }),
    ),
  ).rejects.toMatchObject({ code: "UNKNOWN_RESOLUTION_ACK_REQUIRED" });
  await f.change(ids[0]!, (ctx) =>
    budget.resolveLocalUnknown(ctx, f.owner.actor, ids[0]!, {
      actual: null,
      proof: "ACKNOWLEDGED_DUPLICATE_COST_RISK",
      reason: "Operator investigated",
      acknowledge_duplicate_cost_risk: true,
    }),
  );
  await f.reserve(ids[5]!);
});
test("site cap adds to workspace totals and incomplete account lock set cannot bypass caps", async () => {
  const f = await fixture("100", "100");
  await withTenant(db.pool, f.owner.actor.workspaceId, (tx) =>
    budget.configureLocalPolicy(tx, f.owner.actor, f.site.id, {
      funding: "byok",
      daily_limit_micros: "5",
      monthly_limit_micros: "100",
      expected_version: 0,
    }),
  );
  const id = await f.run();
  await expect(f.reserve(id)).rejects.toMatchObject({
    code: "AI_BUDGET_EXCEEDED",
  });
  await expect(
    withTenant(db.pool, f.owner.actor.workspaceId, async (tx) => {
      const s = await budget.discoverAccounts(tx, {
        siteId: f.site.id,
        funding: "byok",
      });
      const ctx = await budget.lockUsageAccounts(tx, s.account_ids.slice(0, 1));
      await budget.reserveUsage(ctx, id, estimate, {
        siteId: f.site.id,
        funding: "byok",
        policy_version: s.policy_version,
      });
    }),
  ).rejects.toMatchObject({ code: "USAGE_ACCOUNT_SET_CHANGED" });
});
test("outer rollback and expired lock context cannot persist reservations", async () => {
  const f = await fixture(),
    id = await f.run();
  let context!: Awaited<ReturnType<typeof budget.lockUsageAccounts>>;
  await expect(
    withTenant(db.pool, f.owner.actor.workspaceId, async (tx) => {
      const s = await budget.discoverAccounts(tx, {
        siteId: f.site.id,
        funding: "byok",
      });
      context = await budget.lockUsageAccounts(
        tx,
        [...s.account_ids].reverse(),
      );
      await budget.reserveUsage(context, id, estimate, {
        siteId: f.site.id,
        funding: "byok",
        policy_version: s.policy_version,
      });
      throw new Error("caller rollback");
    }),
  ).rejects.toThrow("caller rollback");
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int n FROM usage_ledger WHERE run_id=$1",
        [id],
      )
    ).rows[0].n,
  ).toBe(0);
  await expect(
    withTenant(db.pool, f.owner.actor.workspaceId, () =>
      budget.reserveUsage(context, id, estimate, {
        siteId: f.site.id,
        funding: "byok",
        policy_version: "stale",
      }),
    ),
  ).rejects.toMatchObject({ code: "USAGE_LOCK_CONTEXT_EXPIRED" });
});
test("immutable price versions and tightening limits never erase held usage", async () => {
  const f = await fixture("100", "100"),
    id = await f.run();
  await f.reserve(id);
  await f.change(id, (ctx) => budget.markUsageUnknown(ctx, id, "TIMEOUT"));
  await expect(
    withTenant(db.pool, f.owner.actor.workspaceId, (tx) =>
      budget.configureLocalPolicy(tx, f.owner.actor, null, {
        funding: "byok",
        daily_limit_micros: "5",
        monthly_limit_micros: "100",
        expected_version: 1,
      }),
    ),
  ).rejects.toMatchObject({ code: "BUDGET_BELOW_COMMITTED_USAGE" });
  await expect(
    withTenant(db.pool, f.owner.actor.workspaceId, async (tx) => {
      const s = await budget.discoverAccounts(tx, {
          siteId: f.site.id,
          funding: "byok",
        }),
        ctx = await budget.lockUsageAccounts(tx, s.account_ids);
      await budget.reserveUsage(
        ctx,
        await f.run(),
        {
          ...estimate,
          price: { ...price, input_micros_per_million: "2000000" },
        },
        {
          siteId: f.site.id,
          funding: "byok",
          policy_version: s.policy_version,
        },
      );
    }),
  ).rejects.toMatchObject({ code: "PRICE_VERSION_CONFLICT" });
});
test("manual duplicate-risk release records actual acknowledged proof and reason rather than invented zero-cost evidence", async () => {
  const f = await fixture(),
    id = await f.run();
  await f.reserve(id);
  await f.change(id, (ctx) => budget.markUsageUnknown(ctx, id, "TIMEOUT"));
  await f.change(id, (ctx) =>
    budget.resolveLocalUnknown(ctx, f.owner.actor, id, {
      actual: null,
      proof: "ACKNOWLEDGED_DUPLICATE_COST_RISK",
      reason: "No usage lookup; operator accepts duplicate cost",
      acknowledge_duplicate_cost_risk: true,
    }),
  );
  expect(
    (
      await db.root.query(
        "SELECT release_proof FROM ai_usage_reservations WHERE run_id=$1",
        [id],
      )
    ).rows[0].release_proof,
  ).toBe("ACKNOWLEDGED_DUPLICATE_COST_RISK");
  const releases = (
    await db.root.query(
      "SELECT amount_micros,reserved_delta,spent_delta FROM usage_ledger WHERE run_id=$1 AND kind='release'",
      [id],
    )
  ).rows;
  expect(
    releases.every(
      (r) =>
        r.amount_micros === "10" &&
        r.reserved_delta === "-10" &&
        r.spent_delta === "0",
    ),
  ).toBe(true);
  const a = (
    await db.root.query(
      "SELECT safe_metadata FROM audit_events WHERE resource_id=$1 AND action LIKE 'ai.usage.resolved.%'",
      [id],
    )
  ).rows[0];
  expect(a.safe_metadata.reason).toBe(
    "No usage lookup; operator accepts duplicate cost",
  );
});
async function platformFixture() {
  const f = await fixture("1000", "1000");
  await db.root.query(
    "INSERT INTO ai_budget_policies(workspace_id,funding,daily_limit_micros,monthly_limit_micros)VALUES($1,'platform',1000,1000)",
    [f.owner.actor.workspaceId],
  );
  const wallet = (
    await db.root.query(
      "INSERT INTO budget_accounts(workspace_id,funding,scope,limit_micros)VALUES($1,'platform','prepaid',100)RETURNING id",
      [f.owner.actor.workspaceId],
    )
  ).rows[0].id;
  async function reserve(id: string, at?: Date) {
    return withTenant(db.pool, f.owner.actor.workspaceId, async (tx) => {
      const s = await budget.discoverAccounts(tx, {
          siteId: f.site.id,
          funding: "platform",
          at,
        }),
        ctx = await budget.lockUsageAccounts(tx, s.account_ids);
      return budget.reserveUsage(ctx, id, estimate, {
        siteId: f.site.id,
        funding: "platform",
        policy_version: s.policy_version,
      });
    });
  }
  return { ...f, wallet, reserve };
}
test("platform periodic buckets roll forward without credit mint or old unknown wallet release", async () => {
  const f = await platformFixture(),
    id = await f.run(),
    before = await f.reserve(id, new Date("2026-01-31T23:59:59Z"));
  expect(before.accounts).toHaveLength(3);
  await f.change(id, (ctx) => budget.markUsageUnknown(ctx, id, "TIMEOUT"));
  await f.reserve(await f.run(), new Date("2026-02-01T00:00:00Z"));
  expect(
    (
      await db.root.query(
        "SELECT reserved_micros,spent_micros,limit_micros FROM budget_accounts WHERE id=$1",
        [f.wallet],
      )
    ).rows[0],
  ).toMatchObject({
    reserved_micros: "20",
    spent_micros: "0",
    limit_micros: "100",
  });
  await expect(
    withTenant(db.pool, f.owner.actor.workspaceId, (tx) =>
      tx.query("UPDATE budget_accounts SET limit_micros=999 WHERE id=$1", [
        f.wallet,
      ]),
    ),
  ).rejects.toThrow();
  await expect(
    withTenant(db.pool, f.owner.actor.workspaceId, (tx) =>
      tx.query(
        "INSERT INTO budget_accounts(workspace_id,funding,scope,limit_micros)VALUES($1,'platform','trial',999)",
        [f.owner.actor.workspaceId],
      ),
    ),
  ).rejects.toThrow();
});
test("Owner cannot resolve platform unknown, and metadata incident/support escalation is idempotent", async () => {
  const f = await platformFixture(),
    id = await f.run();
  await f.reserve(id);
  await f.change(id, (ctx) => budget.markUsageUnknown(ctx, id, "TIMEOUT"));
  await expect(
    f.change(id, (ctx) =>
      budget.resolveLocalUnknown(ctx, f.owner.actor, id, {
        actual: null,
        proof: "ACKNOWLEDGED_DUPLICATE_COST_RISK",
        reason: "Owner cannot release platform funds",
        acknowledge_duplicate_cost_risk: true,
      }),
    ),
  ).rejects.toMatchObject({ code: "PLATFORM_FINANCE_REQUIRED" });
  await db.root.query(
    "UPDATE ai_usage_reservations SET unknown_at=now()-interval'25 hours'WHERE run_id=$1",
    [id],
  );
  for (let i = 0; i < 2; i++)
    await f.change(id, async (ctx) => {
      expect(await budget.escalateUnknown(ctx, id)).toEqual({
        incident_due: true,
        support_due: true,
      });
    });
  const events = (
    await db.root.query(
      "SELECT event_type,payload FROM outbox_events WHERE aggregate_id=$1",
      [id],
    )
  ).rows;
  expect(events).toHaveLength(2);
  expect(
    events.every(
      (e) => JSON.stringify(e.payload) === JSON.stringify({ run_id: id }),
    ),
  ).toBe(true);
  expect(
    (
      await db.root.query(
        "SELECT reserved_micros FROM budget_accounts WHERE id=$1",
        [f.wallet],
      )
    ).rows[0].reserved_micros,
  ).toBe("10");
});
test("confirmed usage settles original financial holds after workspace deletion barrier while new admission fails", async () => {
  const f = await fixture(),
    id = await f.run();
  await f.reserve(id);
  await db.root.query(
    "UPDATE workspaces SET lifecycle='deleting' WHERE id=$1",
    [f.owner.actor.workspaceId],
  );
  await f.change(id, (ctx) =>
    budget.settleUsage(ctx, id, {
      input_tokens: 2,
      output_tokens: 0,
      reasoning_tokens: 0,
      attempts: 1,
    }),
  );
  await expect(f.reserve(await f.run())).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  expect(
    (
      await db.root.query(
        "SELECT state FROM ai_usage_reservations WHERE run_id=$1",
        [id],
      )
    ).rows[0].state,
  ).toBe("settled");
});
test("Owner acknowledged resolution replay is idempotent and stale demotion refuses correction", async () => {
  const f = await fixture("1000", "1000"),
    id = await f.run();
  await f.reserve(id);
  await f.change(id, (ctx) => budget.markUsageUnknown(ctx, id, "TIMEOUT"));
  const input = {
    actual: null,
    proof: "ACKNOWLEDGED_DUPLICATE_COST_RISK" as const,
    reason: "Explicit operator evidence",
    acknowledge_duplicate_cost_risk: true as const,
  };
  await f.change(id, (ctx) =>
    budget.resolveLocalUnknown(ctx, f.owner.actor, id, input),
  );
  await f.change(id, (ctx) =>
    budget.resolveLocalUnknown(ctx, f.owner.actor, id, input),
  );
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int n FROM audit_events WHERE resource_id=$1 AND action LIKE 'ai.usage.resolved.%'",
        [id],
      )
    ).rows[0].n,
  ).toBe(1);
  const next = await f.run();
  await f.reserve(next);
  await f.change(next, (ctx) => budget.markUsageUnknown(ctx, next, "TIMEOUT"));
  await db.root.query("UPDATE memberships SET role='admin'WHERE id=$1", [
    f.owner.actor.membershipId,
  ]);
  await expect(
    f.change(next, (ctx) =>
      budget.resolveLocalUnknown(ctx, f.owner.actor, next, input),
    ),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});
test("bound violation retains reserve until unknown, timeout never charges upper automatically", async () => {
  const f = await fixture(),
    id = await f.run();
  await f.reserve(id);
  await expect(
    f.change(id, (ctx) =>
      budget.settleUsage(ctx, id, {
        input_tokens: 10,
        output_tokens: 10,
        reasoning_tokens: 0,
        attempts: 1,
      }),
    ),
  ).rejects.toMatchObject({ code: "USAGE_BOUND_EXCEEDED" });
  await f.change(id, (ctx) =>
    budget.markUsageUnknown(ctx, id, "USAGE_BOUND_EXCEEDED"),
  );
  const rows = (
    await db.root.query(
      "SELECT reserved_micros,spent_micros FROM budget_accounts WHERE workspace_id=$1",
      [f.owner.actor.workspaceId],
    )
  ).rows;
  expect(
    rows.every((r) => r.reserved_micros === "10" && r.spent_micros === "0"),
  ).toBe(true);
  await expect(
    f.change(id, (ctx) => budget.releaseUsage(ctx, id, "NOT_STARTED")),
  ).rejects.toMatchObject({ code: "USAGE_RESERVATION_CONFLICT" });
});
test("foreign accounts are invisible; platform calendar helper cannot mint wallets or act on another tenant", async () => {
  const a = await fixture(),
    id = await a.run(),
    r = await a.reserve(id),
    b = await fixture();
  await expect(
    withTenant(db.pool, b.owner.actor.workspaceId, (tx) =>
      budget.lockUsageAccounts(
        tx,
        r.accounts.map((x) => x.account_id),
      ),
    ),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(
    await withTenant(
      db.pool,
      b.owner.actor.workspaceId,
      async (tx) =>
        (
          await tx.query(
            "SELECT * FROM ai_usage_reservations WHERE run_id=$1",
            [id],
          )
        ).rows,
    ),
  ).toHaveLength(0);
  const p = await platformFixture(),
    policy = (
      await db.root.query(
        "SELECT id FROM ai_budget_policies WHERE workspace_id=$1 AND funding='platform'",
        [p.owner.actor.workspaceId],
      )
    ).rows[0].id;
  await expect(
    withTenant(db.pool, p.owner.actor.workspaceId, (tx) =>
      tx.query("SELECT ensure_ai_platform_bucket($1,'prepaid')", [policy]),
    ),
  ).rejects.toThrow("INVALID_BUDGET_BUCKET");
  await expect(
    withTenant(db.pool, b.owner.actor.workspaceId, (tx) =>
      tx.query("SELECT ensure_ai_platform_bucket($1,'day')", [policy]),
    ),
  ).rejects.toThrow("PLATFORM_POLICY_UNAVAILABLE");
  await expect(db.auth.query("SELECT * FROM ai_credentials")).rejects.toThrow();
});
test("one transaction reserves multiple runs using the same held context without a stale balance", async () => {
  const f = await fixture("15", "100"),
    a = await f.run(),
    b = await f.run();
  await expect(
    withTenant(db.pool, f.owner.actor.workspaceId, async (tx) => {
      const s = await budget.discoverAccounts(tx, {
          siteId: f.site.id,
          funding: "byok",
        }),
        ctx = await budget.lockUsageAccounts(tx, s.account_ids);
      await budget.reserveUsage(ctx, a, estimate, {
        siteId: f.site.id,
        funding: "byok",
        policy_version: s.policy_version,
      });
      await budget.reserveUsage(ctx, b, estimate, {
        siteId: f.site.id,
        funding: "byok",
        policy_version: s.policy_version,
      });
    }),
  ).rejects.toMatchObject({ code: "AI_BUDGET_EXCEEDED" });
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int n FROM ai_usage_reservations WHERE run_id=ANY($1::uuid[])",
        [[a, b]],
      )
    ).rows[0].n,
  ).toBe(0);
});
