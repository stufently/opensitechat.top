import { afterAll, beforeAll, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { KnowledgeService } from "../../packages/domain/src/knowledge/service.js";
import { UsageBudgetService } from "../../packages/domain/src/ai/budget.js";
import { AIService } from "../../packages/domain/src/ai/service.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";
import {
  LocalTombstoneStore,
  enrollLocalTombstoneStore,
} from "../../packages/adapters/src/privacy/tombstones.js";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
import {
  AIProviderError,
  type AIProvider,
} from "../../packages/domain/src/ports/ai-provider.js";
import type { PriceSnapshot } from "../../packages/domain/src/ai/pricing.js";

const db = attachmentDatabase();
const budget = new UsageBudgetService();
const services: PrivacyService[] = [];
const ais: AIService[] = [];
let root: string, store: LocalTombstoneStore, storage: LocalStorage;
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
const usedAck = { kind: "used" as const, acknowledge: true as const };
const zeroRelease = {
  kind: "release" as const,
  proof: "PROVIDER_CONFIRMED_ZERO" as const,
};
const actual = {
  input_tokens: 2,
  output_tokens: 1,
  reasoning_tokens: 0,
  attempts: 1,
};
const settle = { kind: "settle" as const, actual };

beforeAll(async () => {
  await db.start();
  root = await mkdtemp("/var/tmp/task14-helper-privacy-");
  const directory = `${root}/journal`,
    backupDirectory = `${root}/mirror`,
    originId = randomUUID();
  await mkdir(directory, { mode: 0o700 });
  await mkdir(backupDirectory, { mode: 0o700 });
  await enrollLocalTombstoneStore({
    directory,
    backupDirectory,
    originId,
    retainedFrom: "2020-01-01T00:00:00.000Z",
  });
  store = new LocalTombstoneStore({ directory, backupDirectory, originId });
  storage = new LocalStorage(`${root}/files`);
}, 120_000);
afterAll(async () => {
  await Promise.all([...services, ...ais].map((s) => s.stop()));
  await db.stop();
  await rm(root, { recursive: true, force: true });
});

function privacy() {
  const service = new PrivacyService(db.pool, storage, store, {
    queue: { async deleteEvent() {} },
    hashingKey: db.config.hashingKey,
  });
  services.push(service);
  return service;
}
async function untilDone(
  service: PrivacyService,
  userId: string,
  jobId: string,
) {
  for (let i = 0; i < 20; i++) {
    await service.tick(db.jobs);
    if ((await service.jobForAccount({ userId }, jobId)).state === "completed")
      return service.jobForAccount({ userId }, jobId);
  }
  throw new Error("privacy job did not complete");
}
async function agentFor(workspaceId: string) {
  return (await db.member("agent", workspaceId)).actor;
}
async function scene(
  providerName: string,
  provider: AIProvider,
  callLimit: number,
) {
  const owner = await db.member();
  const origin = `https://${randomUUID()}.test`;
  const site = await new WorkspacesService(db.pool).createSite(owner.actor, {
    name: "Privacy",
    origin,
  });
  const visitors = new VisitorService(db.pool, db.auth, db.config);
  const session = await visitors.createSession(site.public_key, origin);
  const visitor = await visitors.authenticate(session.token);
  const chat = new ConversationsService(db.pool);
  const conversation = (
    await chat.createConversation(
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
  await new KnowledgeService(db.pool).save(owner.actor, site.id, {
    title: "Support",
    body: "Support hours are 09:00–17:00 UTC.",
    published: true,
  });
  const ai = new AIService(db.pool, new Map([[providerName, provider]]));
  ais.push(ai);
  await ai.configure(owner.actor, site.id, {
    provider: providerName,
    enabled: true,
    call_limit: callLimit,
  });
  const visitorId = (
    await db.root.query("SELECT visitor_id FROM conversations WHERE id=$1", [
      conversation.id,
    ])
  ).rows[0].visitor_id as string;
  const messageId = (
    await db.root.query("SELECT id FROM messages WHERE conversation_id=$1", [
      conversation.id,
    ])
  ).rows[0].id as string;
  return {
    owner,
    site,
    origin,
    visitors,
    chat,
    conversation,
    ai,
    visitorId,
    messageId,
    agent: await agentFor(owner.actor.workspaceId),
  };
}
async function calls(workspaceId: string) {
  const row = (
    await db.root.query(
      "SELECT COALESCE(sum(used_calls),0)::int AS used_calls, COALESCE(sum(pending_calls),0)::int AS pending_calls FROM privacy_call_totals WHERE workspace_id=$1",
      [workspaceId],
    )
  ).rows[0];
  return {
    used_calls: row.used_calls as number,
    pending_calls: row.pending_calls as number,
  };
}

test("unpriced unknowns stay anonymous after visitor purge and still block the site", async () => {
  let generated = 0;
  const provider: AIProvider = {
    metadata: () => ({
      accounting: "unpriced_cli_calls",
      embeddings: false,
      usageLookup: false,
    }),
    async generate() {
      generated += 1;
      throw new AIProviderError("TIMEOUT");
    },
  };
  const s = await scene("codex", provider, 5);
  const runIds: string[] = [];
  for (let i = 0; i < 5; i++) {
    const run = await s.ai.request(
      s.owner.actor,
      s.conversation.id,
      randomUUID(),
    );
    runIds.push(run.id);
    await s.ai.execute(s.owner.actor.workspaceId, run.id);
  }
  expect(generated).toBe(5);
  expect(
    (await s.ai.usage(s.owner.actor)).counts.find((x) => x.state === "unknown")
      ?.count,
  ).toBe(5);
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int AS n FROM ai_call_ledger WHERE workspace_id=$1 AND state='unknown'",
        [s.owner.actor.workspaceId],
      )
    ).rows[0].n,
  ).toBe(5);
  const service = privacy();
  const done = await untilDone(
    service,
    s.owner.actor.userId,
    (
      await service.requestDeletion(s.owner.actor, {
        kind: "visitor",
        id: s.visitorId,
      })
    ).id,
  );
  const ownerUsage = await s.ai.usage(s.owner.actor);
  expect(ownerUsage.counts.find((x) => x.state === "unknown")?.count).toBe(5);
  expect(ownerUsage.anonymous_unresolved).toHaveLength(5);
  expect((await s.ai.usage(s.agent)).anonymous_unresolved).toEqual([]);
  const hidden = JSON.stringify(done) + JSON.stringify(ownerUsage);
  for (const id of [s.visitorId, s.messageId, ...runIds])
    expect(hidden).not.toContain(id);
  for (const id of runIds) {
    expect(
      (await db.root.query("SELECT 1 FROM ai_runs WHERE id=$1", [id])).rowCount,
    ).toBe(0);
    expect(
      (
        await db.root.query("SELECT 1 FROM ai_call_ledger WHERE run_id=$1", [
          id,
        ])
      ).rowCount,
    ).toBe(0);
  }
  expect(
    (
      await db.root.query("SELECT 1 FROM messages WHERE conversation_id=$1", [
        s.conversation.id,
      ])
    ).rowCount,
  ).toBe(0);
  expect(
    (await db.root.query("SELECT 1 FROM visitors WHERE id=$1", [s.visitorId]))
      .rowCount,
  ).toBe(0);
  const session = await s.visitors.createSession(s.site.public_key, s.origin);
  const live = await s.visitors.authenticate(session.token);
  const next = (
    await s.chat.createConversation(
      live,
      {
        first_message: {
          client_message_id: randomUUID(),
          body: "Next",
          attachment_ids: [],
        },
      },
      randomUUID(),
    )
  ).conversation;
  await expect(
    s.ai.request(s.owner.actor, next.id, randomUUID()),
  ).rejects.toMatchObject({ code: "AI_PENDING_LIMIT" });
  expect(generated).toBe(5);
  const selected = await withTenant(db.pool, s.owner.actor.workspaceId, (tx) =>
    tx.query<{
      id: string;
      workspace_id: string | null;
      site_id: string | null;
      period: string;
      used_calls: number;
      pending_calls: number;
    }>(
      "SELECT id, workspace_id, site_id, period::text, used_calls::int, pending_calls::int FROM privacy_call_totals",
    ),
  );
  expect(selected.rows).toHaveLength(1);
  const bucket = selected.rows[0]!;
  expect(bucket.workspace_id).toBe(s.owner.actor.workspaceId);
  expect(bucket.site_id).toBe(s.site.id);
  expect(bucket.period).toMatch(/^\d{4}-\d{2}-\d{2}/);
  expect(bucket).toMatchObject({ used_calls: 5, pending_calls: 5 });
  const fins = await withTenant(db.pool, s.owner.actor.workspaceId, (tx) =>
    tx.query<{
      state: string;
      amount_micros: string;
      settled_micros: string;
      funding: string | null;
      price: PriceSnapshot | null;
      call_bucket_id: string;
    }>(
      "SELECT state, amount_micros::text, settled_micros::text, funding, price, call_bucket_id FROM privacy_financial_records",
    ),
  );
  expect(fins.rows).toHaveLength(5);
  for (const fin of fins.rows) {
    expect(fin.state).toBe("unknown");
    expect(fin.settled_micros).toBe("0");
    expect(fin.amount_micros).toMatch(/^\d+$/);
    expect(fin.price).toEqual({ max_attempts: 1 });
    expect(fin.call_bucket_id).toBe(bucket.id);
  }
  await expect(
    withTenant(db.pool, s.owner.actor.workspaceId, (tx) =>
      tx.query("UPDATE privacy_call_totals SET pending_calls=0"),
    ),
  ).rejects.toThrow();
  await expect(
    withTenant(db.pool, s.owner.actor.workspaceId, (tx) =>
      tx.query("UPDATE privacy_financial_records SET amount_micros=0"),
    ),
  ).rejects.toThrow();
  const first = ownerUsage.anonymous_unresolved[0]!.id,
    second = ownerUsage.anonymous_unresolved[1]!.id;
  await withTenant(db.pool, s.owner.actor.workspaceId, (tx) =>
    budget.reconcileAnonymous(tx, s.owner.actor, first, usedAck),
  );
  expect(await calls(s.owner.actor.workspaceId)).toEqual({
    used_calls: 5,
    pending_calls: 4,
  });
  await withTenant(db.pool, s.owner.actor.workspaceId, (tx) =>
    budget.reconcileAnonymous(tx, s.owner.actor, first, usedAck),
  );
  expect(await calls(s.owner.actor.workspaceId)).toEqual({
    used_calls: 5,
    pending_calls: 4,
  });
  await s.ai.reconcileAnonymous(s.owner.actor, second, zeroRelease);
  expect(await calls(s.owner.actor.workspaceId)).toEqual({
    used_calls: 4,
    pending_calls: 3,
  });
  await s.ai.reconcileAnonymous(s.owner.actor, second, zeroRelease);
  expect(await calls(s.owner.actor.workspaceId)).toEqual({
    used_calls: 4,
    pending_calls: 3,
  });
});

test.each(["unknown", "used"])(
  "priced unknown with %s admission keeps reserved 10 and settles actual 3 once",
  async (callState) => {
    const s = await scene(
      "synthetic",
      {
        metadata: () => ({
          accounting: "priced",
          bounded: true,
          price,
          funding: "byok",
          embeddings: false,
          usageLookup: false,
        }),
        async generate() {
          throw new Error("no provider replay");
        },
      },
      50,
    );
    await withTenant(db.pool, s.owner.actor.workspaceId, (tx) =>
      budget.configureLocalPolicy(tx, s.owner.actor, null, {
        funding: "byok",
        daily_limit_micros: "100",
        monthly_limit_micros: "100",
        expected_version: 0,
      }),
    );
    const runId = (
      await db.root.query(
        "INSERT INTO ai_runs(workspace_id,site_id,conversation_id,request_key,requested_by,provider,trigger_seq,handling_version,knowledge_version,state) VALUES($1,$2,$3,$4,$5,'synthetic',1,1,1,'succeeded') RETURNING id",
        [
          s.owner.actor.workspaceId,
          s.site.id,
          s.conversation.id,
          randomUUID(),
          s.owner.actor.membershipId,
        ],
      )
    ).rows[0].id as string;
    await withTenant(db.pool, s.owner.actor.workspaceId, async (tx) => {
      const selection = await budget.discoverAccounts(tx, {
        siteId: s.site.id,
        funding: "byok",
      });
      const ctx = await budget.lockUsageAccounts(tx, selection.account_ids);
      await budget.reserveUsage(ctx, runId, estimate, {
        siteId: s.site.id,
        funding: "byok",
        policy_version: selection.policy_version,
      });
      await budget.markUsageUnknown(ctx, runId, "TIMEOUT");
    });
    await db.root.query(
      "INSERT INTO ai_call_ledger(workspace_id,site_id,run_id,state)VALUES($1,$2,$3,$4)",
      [s.owner.actor.workspaceId, s.site.id, runId, callState],
    );
    expect(
      (
        await db.root.query(
          "SELECT state FROM ai_call_ledger WHERE run_id=$1",
          [runId],
        )
      ).rows[0].state,
    ).toBe(callState);
    const service = privacy();
    await untilDone(
      service,
      s.owner.actor.userId,
      (
        await service.requestDeletion(s.owner.actor, {
          kind: "visitor",
          id: s.visitorId,
        })
      ).id,
    );
    const accounts = () =>
      db.root.query(
        "SELECT reserved_micros, spent_micros FROM budget_accounts WHERE workspace_id=$1",
        [s.owner.actor.workspaceId],
      );
    for (const row of (await accounts()).rows)
      expect(row).toEqual({ reserved_micros: "10", spent_micros: "0" });
    expect(
      (await db.root.query("SELECT 1 FROM ai_runs WHERE id=$1", [runId]))
        .rowCount,
    ).toBe(0);
    expect(
      (
        await db.root.query("SELECT 1 FROM usage_ledger WHERE run_id=$1", [
          runId,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await db.root.query("SELECT 1 FROM ai_call_ledger WHERE run_id=$1", [
          runId,
        ])
      ).rowCount,
    ).toBe(0);
    const unresolved = (await s.ai.usage(s.owner.actor)).anonymous_unresolved;
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]).toMatchObject({
      funding: "byok",
      state: "unknown",
      amount_micros: "10",
    });
    expect((await s.ai.usage(s.agent)).anonymous_unresolved).toEqual([]);
    const finId = unresolved[0]!.id;
    const before = (
      await db.root.query<{
        state: string;
        amount_micros: string;
        settled_micros: string;
        funding: string;
        price: PriceSnapshot;
        call_bucket_id: string;
      }>(
        "SELECT state, amount_micros::text, settled_micros::text, funding, price, call_bucket_id FROM privacy_financial_records WHERE id=$1",
        [finId],
      )
    ).rows[0];
    expect(before).toMatchObject({
      state: "unknown",
      amount_micros: "10",
      settled_micros: "0",
      funding: "byok",
    });
    expect(before!.price).toMatchObject({
      input_micros_per_million: 1000000,
      max_input_tokens: 10,
    });
    expect(before!.call_bucket_id).toMatch(/^[0-9a-f-]{36}$/i);
    const foreign = await db.member();
    await expect(
      s.ai.reconcileAnonymous(foreign.actor, finId, settle),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      s.ai.reconcileAnonymous(s.agent, finId, settle),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    for (const row of (await accounts()).rows)
      expect(row).toEqual({ reserved_micros: "10", spent_micros: "0" });
    await s.ai.reconcileAnonymous(s.owner.actor, finId, {
      ...settle,
      actual: { ...actual, external_usage_id: "provider/request_1" },
    });
    await s.ai.reconcileAnonymous(s.owner.actor, finId, settle);
    expect(
      (
        await db.root.query(
          "SELECT external_usage_id FROM privacy_financial_records WHERE id=$1",
          [finId],
        )
      ).rows[0].external_usage_id,
    ).toBe("provider/request_1");
    await expect(
      s.ai.reconcileAnonymous(s.owner.actor, finId, {
        ...settle,
        actual: { ...actual, external_usage_id: "different" },
      }),
    ).rejects.toMatchObject({ code: "USAGE_RESERVATION_CONFLICT" });
    for (const row of (await accounts()).rows)
      expect(row).toEqual({ reserved_micros: "0", spent_micros: "3" });
    expect(
      (
        await db.root.query(
          "SELECT state, amount_micros::text, settled_micros::text FROM privacy_financial_records WHERE id=$1",
          [finId],
        )
      ).rows[0],
    ).toMatchObject({
      state: "settled",
      amount_micros: "10",
      settled_micros: "3",
    });
  },
);

test("workspace erase keeps one anonymous pending bucket and the user job", async () => {
  let generated = 0;
  const provider: AIProvider = {
    metadata: () => ({
      accounting: "unpriced_cli_calls",
      embeddings: false,
      usageLookup: false,
    }),
    async generate() {
      generated += 1;
      throw new AIProviderError("TIMEOUT");
    },
  };
  const s = await scene("codex", provider, 50);
  const run = await s.ai.request(
    s.owner.actor,
    s.conversation.id,
    randomUUID(),
  );
  await s.ai.execute(s.owner.actor.workspaceId, run.id);
  const before = new Set(
    (await db.root.query("SELECT id FROM privacy_call_totals")).rows.map(
      (row) => row.id as string,
    ),
  );
  const service = privacy();
  const job = await service.requestDeletion(s.owner.actor, {
    kind: "workspace",
  });
  const done = await untilDone(service, s.owner.actor.userId, job.id);
  expect(generated).toBe(1);
  const polled = await service.jobForAccount(
    { userId: s.owner.actor.userId },
    job.id,
  );
  expect(polled.state).toBe("completed");
  const safe = JSON.stringify(done) + JSON.stringify(polled);
  for (const id of [s.visitorId, s.messageId, run.id, s.conversation.id])
    expect(safe).not.toContain(id);
  const created = (
    await db.root.query<{
      id: string;
      workspace_id: string | null;
      site_id: string | null;
      pending_calls: number;
    }>(
      "SELECT id, workspace_id, site_id, pending_calls::int FROM privacy_call_totals WHERE workspace_id IS NULL",
    )
  ).rows.filter((row) => !before.has(row.id));
  expect(created).toHaveLength(1);
  expect(created[0]!.site_id).toBeNull();
  expect(created[0]!.pending_calls).toBe(1);
  expect(created[0]!.id).not.toBe(s.owner.actor.workspaceId);
  const financial = (
    await db.root.query(
      "SELECT id FROM privacy_financial_records WHERE workspace_id=$1 AND state='unknown'",
      [s.owner.actor.workspaceId],
    )
  ).rows[0].id;
  const args = [s.owner.actor.workspaceId, financial, "used", null, null];
  await expect(
    db.pool.query("SELECT privacy_reconcile_detached($1,$2,$3,$4,$5)", args),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    db.jobs.query(
      "SELECT privacy_reconcile_financial_internal($1,NULL,NULL,$2,NULL,NULL,true)",
      [financial, "used"],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    db.jobs.query("SELECT privacy_reconcile_detached($1,$2,$3,$4,$5)", [
      randomUUID(),
      ...args.slice(1),
    ]),
  ).rejects.toThrow();
  await db.jobs.query(
    "SELECT privacy_reconcile_detached($1,$2,$3,$4,$5)",
    args,
  );
  await db.jobs.query(
    "SELECT privacy_reconcile_detached($1,$2,$3,$4,$5)",
    args,
  );
  expect(
    (
      await db.root.query(
        "SELECT pending_calls::int,used_calls::int FROM privacy_call_totals WHERE id=$1",
        [created[0]!.id],
      )
    ).rows[0],
  ).toEqual({ pending_calls: 0, used_calls: 1 });
  expect(
    (
      await db.root.query(
        "SELECT state,resolution_kind FROM privacy_financial_records WHERE id=$1",
        [financial],
      )
    ).rows[0],
  ).toEqual({ state: "settled", resolution_kind: "used" });

  expect(
    (
      await db.root.query(
        "SELECT 1 FROM privacy_call_totals WHERE workspace_id=$1",
        [s.owner.actor.workspaceId],
      )
    ).rowCount,
  ).toBe(0);
});

test("terminal finance can resolve a separate unknown admission without posting money again", async () => {
  const { actor } = await db.member();
  const site = (
    await db.root.query(
      "INSERT INTO sites(workspace_id,name)VALUES($1,'Accounting')RETURNING id",
      [actor.workspaceId],
    )
  ).rows[0].id;
  const bucket = (
    await db.root.query(
      "INSERT INTO privacy_call_totals(workspace_id,site_id,period,used_calls,pending_calls)VALUES($1,$2,current_date,1,1)RETURNING id",
      [actor.workspaceId, site],
    )
  ).rows[0].id;
  const fin = (
    await db.root.query(
      "INSERT INTO privacy_financial_records(workspace_id,state,amount_micros,settled_micros,funding,currency,provider,price,call_bucket_id,call_pending)VALUES($1,'settled',10,3,'byok','USD','synthetic',$2,$3,true)RETURNING id",
      [
        actor.workspaceId,
        {
          input_micros_per_million: 1000000,
          output_micros_per_million: 1000000,
          reasoning_micros_per_million: 1000000,
          max_input_tokens: 10,
          max_output_tokens: 10,
          max_reasoning_tokens: 10,
          max_attempts: 1,
        },
        bucket,
      ],
    )
  ).rows[0].id;
  for (let n = 0; n < 2; n++)
    await withTenant(db.pool, actor.workspaceId, (tx) =>
      budget.reconcileAnonymous(tx, actor, fin, usedAck),
    );
  expect(
    (
      await db.root.query(
        "SELECT state,settled_micros,call_pending FROM privacy_financial_records WHERE id=$1",
        [fin],
      )
    ).rows[0],
  ).toEqual({ state: "settled", settled_micros: "3", call_pending: false });
  expect(await calls(actor.workspaceId)).toEqual({
    used_calls: 1,
    pending_calls: 0,
  });
});
