import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import {
  withTenant,
  type TenantTx,
} from "../../../db/src/tenant-transaction.js";
import { UsageBudgetService } from "../ai/budget.js";
import { memberTx } from "../workspaces/service.js";
import { validateStorageKey, type StoragePort } from "../ports/storage.js";
import {
  commandKeyId,
  requesterHash,
  type ReplayInput,
  type ReplayReceipt,
  type TombstoneCoverage,
  type TombstoneIntent,
  type TombstonePort,
  type TombstoneReceipt,
  type TombstoneRecord,
} from "./tombstones.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type SafeDeletionJob = {
  id: string;
  state: string;
  created_at: string;
  completed_at: string | null;
  progress: { phase: string; processed: number };
  error_code: string | null;
};

type Claim = { id: string; workspace_id: string; fence: string };
type PurgeMode = "worker" | "replay" | "reconcile";
type FailCode = "STORAGE_UNAVAILABLE" | "RETRY_REQUIRED";

type PrivacyOptions = {
  hashingKey: string;
  blocked?: () => boolean | Promise<boolean>;
  now?: () => Date;
  queue?: {
    deleteEvent(input: {
      workspaceId: string;
      eventId: string;
      signal?: AbortSignal;
    }): Promise<void>;
  };
};

function bind(values: readonly unknown[]): never[] {
  return values as never[];
}

function uuid(value: string, code = "INVALID_INPUT"): string {
  if (!UUID_RE.test(value)) throw new DomainError(400, code);
  return value;
}

function assertDecimal(value: string): void {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
  }
}

function cmpDecimal(left: string, right: string): number {
  assertDecimal(left);
  assertDecimal(right);
  if (left.length !== right.length) return left.length - right.length;
  return left === right ? 0 : left < right ? -1 : 1;
}

function rowOf(value: unknown): { [key: string]: unknown } | undefined {
  if (!value || typeof value !== "object") return undefined;
  return value as { [key: string]: unknown };
}

function asText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseIntent(value: unknown): TombstoneIntent {
  const raw =
    typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  const intent = rowOf(raw);
  if (intent?.version !== 1) {
    throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
  }
  const id = asText(intent.id);
  const origin = asText(intent.origin_id);
  const workspace = asText(intent.workspace_id);
  const requested = asText(intent.requested_at);
  const keyId = asText(intent.command_key_id);
  const hashes = intent.deleted_command_hashes;
  const subject = rowOf(intent.subject);
  if (
    !id ||
    !origin ||
    !workspace ||
    !requested ||
    !keyId ||
    !subject ||
    !UUID_RE.test(id) ||
    !UUID_RE.test(origin) ||
    !UUID_RE.test(workspace) ||
    !UUID_RE.test(keyId) ||
    !Array.isArray(hashes) ||
    hashes.some((item) => typeof item !== "string")
  ) {
    throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
  }
  const kind = subject.kind;
  let parsed: TombstoneIntent["subject"];
  if (kind === "workspace") parsed = { kind: "workspace" };
  else if (kind === "visitor") {
    const visitor = asText(subject.visitor_id);
    if (!visitor || !UUID_RE.test(visitor)) {
      throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
    }
    parsed = { kind: "visitor", visitor_id: visitor };
  } else if (kind === "range") {
    const conversation = asText(subject.conversation_id);
    const cutoff = asText(subject.cutoff);
    const through = asText(subject.through_seq);
    if (!conversation || !UUID_RE.test(conversation) || !cutoff || !through) {
      throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
    }
    assertDecimal(through);
    parsed = {
      kind: "range",
      conversation_id: conversation,
      cutoff,
      through_seq: through,
    };
  } else {
    throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
  }
  return {
    version: 1,
    id,
    origin_id: origin,
    workspace_id: workspace,
    requested_at: requested,
    subject: parsed,
    command_key_id: keyId,
    deleted_command_hashes: hashes as string[],
  };
}

function parseReceipt(value: unknown): TombstoneReceipt {
  const raw =
    typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  const receipt = rowOf(raw);
  const ledger = receipt ? asText(receipt.ledger_id) : undefined;
  const cursor = receipt ? asText(receipt.cursor) : undefined;
  const digest = receipt ? asText(receipt.digest) : undefined;
  if (
    !ledger ||
    !cursor ||
    !digest ||
    !UUID_RE.test(ledger) ||
    !/^[0-9a-f]{64}$/i.test(digest)
  ) {
    throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
  }
  assertDecimal(cursor);
  return { ledger_id: ledger, cursor, digest };
}

function parseCoverage(value: unknown): TombstoneCoverage {
  const coverage = rowOf(value);
  const head = coverage ? rowOf(coverage.head) : undefined;
  const ledger = coverage ? asText(coverage.ledger_id) : undefined;
  const origin = coverage ? asText(coverage.origin_id) : undefined;
  const retained = coverage ? asText(coverage.retained_from) : undefined;
  const cursor = head ? asText(head.cursor) : undefined;
  const digest = head ? asText(head.digest) : undefined;
  if (
    !ledger ||
    !origin ||
    !retained ||
    !cursor ||
    !digest ||
    !UUID_RE.test(ledger) ||
    !UUID_RE.test(origin) ||
    !/^[0-9a-f]{64}$/i.test(digest)
  ) {
    throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
  }
  if (!Number.isFinite(Date.parse(retained)))
    throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
  assertDecimal(cursor);
  return {
    ledger_id: ledger,
    origin_id: origin,
    retained_from: retained,
    head: { cursor, digest },
  };
}

function timeText(value: unknown): string {
  if (typeof value === "string" && Number.isFinite(Date.parse(value)))
    return new Date(value).toISOString();
  if (value instanceof Date) return value.toISOString();
  throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
}

function processedOf(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
}

function toSafe(value: unknown): SafeDeletionJob {
  const raw =
    typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  const job = rowOf(raw);
  if (!job) throw new DomainError(404, "NOT_FOUND");
  const progressRaw = job.progress;
  const progress = rowOf(
    typeof progressRaw === "string"
      ? (JSON.parse(progressRaw) as unknown)
      : progressRaw,
  );
  const id = asText(job.id);
  const state = asText(job.state);
  const phase = progress ? asText(progress.phase) : undefined;
  if (!id || !state || !phase || !UUID_RE.test(id)) {
    throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
  }
  const completed = job.completed_at;
  const errorCode = job.error_code;
  if (
    completed != null &&
    typeof completed !== "string" &&
    !(completed instanceof Date)
  ) {
    throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
  }
  if (errorCode != null && typeof errorCode !== "string") {
    throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
  }
  return {
    id,
    state,
    created_at: timeText(job.created_at),
    completed_at: completed == null ? null : timeText(completed),
    progress: { phase, processed: processedOf(progress?.processed) },
    error_code: errorCode == null ? null : errorCode,
  };
}

function fenceText(value: unknown): string {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return value;
  throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
}

export class PrivacyService {
  private stopped = false;
  private tickGate = false;
  private readonly active = new Map<string, AbortController>();
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly external = new Set<Promise<void>>();
  private readonly externalWorkspaces = new Set<string>();
  private readonly fingerprint: string;
  private readonly budget = new UsageBudgetService();

  constructor(
    private readonly pool: Pool,
    private readonly storage: StoragePort,
    private readonly tombstones: TombstonePort,
    private readonly options: PrivacyOptions,
  ) {
    if (!options.hashingKey) throw new Error("hashingKey required");
    this.fingerprint = commandKeyId(options.hashingKey);
    if (!UUID_RE.test(this.fingerprint)) throw new Error("hashingKey required");
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const controller of this.active.values()) controller.abort();
    await Promise.allSettled([...this.inflight]);
    const pending = [...this.external];
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(pending),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new DOMException(
                "privacy external operation unsettled",
                "TimeoutError",
              ),
            );
          }, 10_000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async requestDeletion(
    actor: Member,
    subject: { kind: "visitor"; id: string } | { kind: "workspace" },
  ): Promise<SafeDeletionJob> {
    return this.occupy(undefined, async (signal) => {
      if (await this.isBlocked())
        throw new DomainError(503, "PRIVACY_UNAVAILABLE");
      const current = await this.freshMember(actor);
      if (subject.kind === "visitor") {
        uuid(subject.id);
        requireRole(current, "admin");
      } else requireRole(current, "owner");
      const coverage = parseCoverage(
        await this.tombstones.coverage({ signal }),
      );
      const requestedAt = (
        this.options.now ?? (() => new Date())
      )().toISOString();
      const candidate: TombstoneIntent = {
        version: 1,
        id: randomUUID(),
        origin_id: coverage.origin_id,
        workspace_id: current.workspaceId,
        requested_at: requestedAt,
        subject:
          subject.kind === "visitor"
            ? { kind: "visitor", visitor_id: subject.id }
            : { kind: "workspace" },
        command_key_id: this.fingerprint,
        deleted_command_hashes: [],
      };
      const hash = requesterHash(this.options.hashingKey, current.userId);
      const jobId = await this.publish(
        current.workspaceId,
        candidate,
        signal,
        (tx) =>
          tx.query(
            "SELECT privacy_begin($1::jsonb, $2::uuid, $3::text, $4::text) AS id",
            bind([
              JSON.stringify(candidate),
              current.membershipId,
              current.userId,
              hash,
            ]),
          ),
      );
      const safe = await this.jobForAccount({ userId: current.userId }, jobId);
      if (!safe) {
        throw new DomainError(503, "PRIVACY_JOURNAL_UNAVAILABLE", {
          job_id: jobId,
        });
      }
      return safe;
    });
  }

  async requestTransferredWorkspaceDeletion(
    actor: Member,
    gateId: string,
  ): Promise<SafeDeletionJob> {
    return this.occupy(undefined, async (signal) => {
      if (await this.isBlocked())
        throw new DomainError(503, "PRIVACY_UNAVAILABLE");
      uuid(actor.workspaceId);
      uuid(actor.membershipId);
      uuid(gateId);
      const current = actor;
      const coverage = parseCoverage(
        await this.tombstones.coverage({ signal }),
      );
      const requestedAt = (
        this.options.now ?? (() => new Date())
      )().toISOString();
      const candidate: TombstoneIntent = {
        version: 1,
        id: randomUUID(),
        origin_id: coverage.origin_id,
        workspace_id: current.workspaceId,
        requested_at: requestedAt,
        subject: { kind: "workspace" },
        command_key_id: this.fingerprint,
        deleted_command_hashes: [],
      };
      const hash = requesterHash(this.options.hashingKey, current.userId);
      const jobId = await this.publish(
        current.workspaceId,
        candidate,
        signal,
        (tx) =>
          tx.query(
            "SELECT transfer_begin_cleanup($1::jsonb, $2::uuid, $3::text, $4::text, $5::uuid) AS id",
            bind([
              JSON.stringify(candidate),
              current.membershipId,
              current.userId,
              hash,
              gateId,
            ]),
          ),
      );
      const safe = await this.jobForAccount({ userId: current.userId }, jobId);
      if (!safe) {
        throw new DomainError(503, "PRIVACY_JOURNAL_UNAVAILABLE", {
          job_id: jobId,
        });
      }
      return safe;
    });
  }

  async requestRange(
    workspaceId: string,
    conversationId: string,
    cutoff: string,
    throughSeq: string,
    commandHashes: readonly string[],
  ): Promise<SafeDeletionJob> {
    return this.occupy(undefined, async (signal) => {
      if (await this.isBlocked())
        throw new DomainError(503, "PRIVACY_UNAVAILABLE");
      uuid(workspaceId);
      uuid(conversationId);
      if (!cutoff || !throughSeq) throw new DomainError(400, "INVALID_INPUT");
      assertDecimal(throughSeq);
      if (commandHashes.some((item) => !/^[0-9a-f]{64}$/i.test(item))) {
        throw new DomainError(400, "INVALID_INPUT");
      }
      const coverage = parseCoverage(
        await this.tombstones.coverage({ signal }),
      );
      const candidate: TombstoneIntent = {
        version: 1,
        id: randomUUID(),
        origin_id: coverage.origin_id,
        workspace_id: workspaceId,
        requested_at: (this.options.now ?? (() => new Date()))().toISOString(),
        subject: {
          kind: "range",
          conversation_id: conversationId,
          cutoff,
          through_seq: throughSeq,
        },
        command_key_id: this.fingerprint,
        deleted_command_hashes: [...commandHashes],
      };
      const jobId = await this.publish(workspaceId, candidate, signal, (tx) =>
        tx.query(
          "SELECT privacy_begin_range($1::jsonb) AS id",
          bind([JSON.stringify(candidate)]),
        ),
      );
      return withTenant(this.pool, workspaceId, async (tx) => {
        const found = rowOf(
          (
            await tx.query(
              "SELECT id, state, created_at, completed_at, jsonb_build_object('phase',phase,'processed',processed) AS progress, error_code FROM privacy_jobs WHERE id = $1",
              bind([jobId]),
            )
          ).rows[0],
        );
        if (!found) {
          throw new DomainError(503, "PRIVACY_JOURNAL_UNAVAILABLE", {
            job_id: jobId,
          });
        }
        return toSafe(found);
      });
    });
  }

  async job(actor: Member, id: string): Promise<SafeDeletionJob> {
    uuid(id);
    return memberTx(this.pool, actor, async (tx, current) => {
      const payload = (
        await tx.query(
          "SELECT id,subject_kind,state,created_at,completed_at,jsonb_build_object('phase',phase,'processed',processed) AS progress,error_code FROM privacy_jobs WHERE id=$1",
          [id],
        )
      ).rows[0];
      if (!payload) throw new DomainError(404, "NOT_FOUND");
      requireRole(
        current,
        payload.subject_kind === "workspace" ? "owner" : "admin",
      );
      return toSafe(payload);
    });
  }

  async jobForAccount(
    account: { userId: string },
    id: string,
  ): Promise<SafeDeletionJob> {
    uuid(id);
    if (typeof account.userId !== "string" || !account.userId)
      throw new DomainError(404, "NOT_FOUND");
    const hash = requesterHash(this.options.hashingKey, account.userId);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('statement_timeout','5000',true), set_config('idle_in_transaction_session_timeout','10000',true)",
      );
      const result = await client.query(
        "SELECT privacy_job_status($1::uuid, $2::text) AS job",
        bind([id, hash]),
      );
      await client.query("COMMIT");
      const payload = rowOf(result.rows[0])?.job;
      if (payload == null) throw new DomainError(404, "NOT_FOUND");
      return toSafe(payload);
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* release still returns the client */
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async tick(jobs: Pool): Promise<void> {
    if (this.stopped || this.tickGate || (await this.isBlocked())) return;
    this.tickGate = true;
    try {
      await this.occupy(undefined, async (signal) => {
        await this.repairPreparing(jobs, signal, 1);
        const claims: Claim[] = [];
        for (let index = 0; index < 2; index += 1) {
          const claim = await this.claimOne(jobs);
          if (!claim) break;
          claims.push(claim);
        }
        await Promise.all(
          claims.map((claim) => this.purgeClaim(claim, signal, "worker")),
        );
      });
    } finally {
      this.tickGate = false;
    }
  }

  async reconcile(
    jobs: Pool,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    await this.occupy(options?.signal, async (signal) => {
      await this.repairPreparing(jobs, signal);
      const pinned = await this.applyRetained(jobs, signal, undefined);
      await this.drain(jobs, signal, "reconcile");
      const again = parseCoverage(await this.tombstones.coverage({ signal }));
      this.sameHead(pinned, again);
      if ((await this.pendingCount(jobs)) !== 0) {
        throw new DomainError(503, "RETRY_REQUIRED");
      }
    });
  }

  /** Internal restore boundary: caller has stopped and drained the source runtime. */
  async replayAfterSourceStop(
    jobs: Pool,
    input: ReplayInput,
  ): Promise<ReplayReceipt> {
    return this.occupy(input.signal, async (signal) => {
      const coverage = parseCoverage(
        await this.tombstones.coverage({ signal }),
      );
      if (
        coverage.ledger_id !== input.expectedLedgerId ||
        coverage.origin_id !== input.expectedOriginId ||
        coverage.head.cursor !== input.through.cursor ||
        coverage.head.digest !== input.through.digest
      )
        throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
      for (let n = 0; n < 100000; n++) {
        signal.throwIfAborted();
        const rows = await this.jobQuery(
          jobs,
          "SELECT privacy_settle_quiesced_writers($1::uuid) AS count",
          [input.expectedOriginId],
        );
        if (Number(rowOf(rows[0])?.count) === 0)
          return this.replay(jobs, { ...input, signal });
      }
      throw new DomainError(503, "RETRY_REQUIRED");
    });
  }

  async replay(jobs: Pool, input: ReplayInput): Promise<ReplayReceipt> {
    return this.occupy(input.signal, async (signal) => {
      uuid(input.expectedLedgerId);
      uuid(input.expectedOriginId);
      if (!Number.isFinite(Date.parse(input.requiredFrom)))
        throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
      assertDecimal(input.through.cursor);
      if (!/^[0-9a-f]{64}$/i.test(input.through.digest)) {
        throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
      }
      const opened = parseCoverage(await this.tombstones.coverage({ signal }));
      if (
        opened.ledger_id !== input.expectedLedgerId ||
        opened.origin_id !== input.expectedOriginId ||
        opened.head.cursor !== input.through.cursor ||
        opened.head.digest !== input.through.digest ||
        Date.parse(opened.retained_from) > Date.parse(input.requiredFrom)
      ) {
        throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
      }
      await this.repairPreparing(jobs, signal);
      const restored = await this.applyRetained(jobs, signal, {
        ledgerId: input.expectedLedgerId,
        originId: input.expectedOriginId,
        through: input.through,
      });
      await this.drain(jobs, signal, "replay");
      const closed = parseCoverage(await this.tombstones.coverage({ signal }));
      if (
        closed.ledger_id !== restored.ledger_id ||
        closed.origin_id !== restored.origin_id ||
        closed.head.cursor !== input.through.cursor ||
        closed.head.digest !== input.through.digest
      ) {
        throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
      }
      if ((await this.pendingCount(jobs)) !== 0) {
        throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
      }
      await this.jobQuery(
        jobs,
        "SELECT privacy_finish_replay($1::uuid, $2::uuid, $3::text, $4::text)",
        [
          closed.ledger_id,
          closed.origin_id,
          closed.head.cursor,
          closed.head.digest,
        ],
      );
      if ((await this.pendingCount(jobs)) !== 0) {
        throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
      }
      const receipt: ReplayReceipt = {
        ledger_id: closed.ledger_id,
        origin_id: closed.origin_id,
        cursor: closed.head.cursor,
        digest: closed.head.digest,
        completed_at: (this.options.now ?? (() => new Date()))().toISOString(),
        pending_jobs: 0,
      };
      return receipt;
    });
  }

  async purgeSubject(claim: Claim, signal?: AbortSignal): Promise<void> {
    uuid(claim.id);
    uuid(claim.workspace_id);
    await this.occupy(signal, (inner) =>
      this.purgeClaim(
        {
          id: claim.id,
          workspace_id: claim.workspace_id,
          fence: fenceText(claim.fence),
        },
        inner,
        "worker",
      ),
    );
  }

  private async freshMember(actor: Member): Promise<Member> {
    if (typeof actor.userId !== "string" || !actor.userId)
      throw new DomainError(404, "NOT_FOUND");
    uuid(actor.membershipId);
    uuid(actor.workspaceId);
    return withTenant(this.pool, actor.workspaceId, async (tx) => {
      const row = rowOf(
        (
          await tx.query(
            "SELECT m.* FROM memberships m JOIN workspaces w ON w.id=m.workspace_id WHERE m.id=$1 AND m.user_id=$2 AND m.state='active' AND w.lifecycle='active'",
            bind([actor.membershipId, actor.userId]),
          )
        ).rows[0],
      );
      if (!row) throw new DomainError(404, "NOT_FOUND");
      const role = row.role;
      if (role !== "owner" && role !== "admin" && role !== "agent") {
        throw new DomainError(409, "MEMBERSHIP_CHANGED");
      }
      const rank: Record<Member["role"], number> = {
        agent: 0,
        admin: 1,
        owner: 2,
      };
      if (rank[role] > rank[actor.role])
        throw new DomainError(409, "MEMBERSHIP_CHANGED");
      return {
        kind: "member",
        userId: actor.userId,
        membershipId: actor.membershipId,
        workspaceId: actor.workspaceId,
        role,
      };
    });
  }

  private async publish(
    workspaceId: string,
    candidate: TombstoneIntent,
    signal: AbortSignal,
    begin: (tx: TenantTx) => Promise<{ rows: unknown[] }>,
  ): Promise<string> {
    const coverage = parseCoverage(await this.tombstones.coverage({ signal }));
    if (candidate.origin_id !== coverage.origin_id) {
      throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
    }
    const begun = await withTenant(this.pool, workspaceId, async (tx) => {
      const idValue = rowOf((await begin(tx)).rows[0])?.id;
      const id = asText(idValue);
      if (!id || !UUID_RE.test(id))
        throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
      const saved = rowOf(
        (
          await tx.query(
            "SELECT intent FROM privacy_jobs WHERE id = $1",
            bind([id]),
          )
        ).rows[0],
      );
      if (!saved) throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
      return { id, intent: parseIntent(saved.intent) };
    });
    if (
      begun.intent.command_key_id !== this.fingerprint ||
      begun.intent.origin_id !== coverage.origin_id ||
      begun.intent.workspace_id !== workspaceId
    ) {
      throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE", {
        job_id: begun.id,
      });
    }
    let receipt: TombstoneReceipt;
    try {
      receipt = parseReceipt(
        await this.tombstones.appendAndSync(begun.intent, { signal }),
      );
    } catch (error) {
      if (
        error instanceof DomainError &&
        error.code !== "PRIVACY_JOURNAL_UNAVAILABLE"
      )
        throw error;
      throw new DomainError(503, "PRIVACY_JOURNAL_UNAVAILABLE", {
        job_id: begun.id,
      });
    }
    await withTenant(this.pool, workspaceId, async (tx) => {
      await tx.query(
        "SELECT privacy_accept_receipt($1::uuid, $2::jsonb)",
        bind([begun.id, JSON.stringify(receipt)]),
      );
    });
    return begun.id;
  }

  private async repairPreparing(
    jobs: Pool,
    signal: AbortSignal,
    maxBatches = 100000,
  ): Promise<void> {
    const seen = new Set<string>();
    for (let batch = 0; batch < maxBatches; batch++) {
      signal.throwIfAborted();
      const due = await this.jobQuery(
        jobs,
        "SELECT workspace_id, id FROM due_privacy_jobs($1::int)",
        [100],
      );
      if (due.length === 0) return;
      let moved = false;
      for (const item of due) {
        const workspaceId = asText(rowOf(item)?.workspace_id);
        const id = asText(rowOf(item)?.id);
        if (
          !workspaceId ||
          !id ||
          !UUID_RE.test(workspaceId) ||
          !UUID_RE.test(id)
        ) {
          throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
        }
        if (seen.has(id)) continue;
        seen.add(id);
        moved = true;
        const intent = await withTenant(this.pool, workspaceId, async (tx) => {
          const saved = rowOf(
            (
              await tx.query(
                "SELECT intent FROM privacy_jobs WHERE id = $1 AND state = 'preparing'",
                bind([id]),
              )
            ).rows[0],
          );
          return saved ? parseIntent(saved.intent) : undefined;
        });
        if (!intent) continue;
        const coverage = parseCoverage(
          await this.tombstones.coverage({ signal }),
        );
        if (
          intent.origin_id !== coverage.origin_id ||
          intent.command_key_id !== this.fingerprint
        ) {
          throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE", {
            job_id: id,
          });
        }
        let receipt: TombstoneReceipt;
        try {
          receipt = parseReceipt(
            await this.tombstones.appendAndSync(intent, { signal }),
          );
        } catch (error) {
          if (
            error instanceof DomainError &&
            error.code !== "PRIVACY_JOURNAL_UNAVAILABLE"
          ) {
            throw error;
          }
          throw new DomainError(503, "PRIVACY_JOURNAL_UNAVAILABLE", {
            job_id: id,
          });
        }
        await withTenant(this.pool, workspaceId, async (tx) => {
          await tx.query(
            "SELECT privacy_accept_receipt($1::uuid, $2::jsonb)",
            bind([id, JSON.stringify(receipt)]),
          );
        });
      }
      if (!moved) throw new DomainError(503, "RETRY_REQUIRED");
    }
  }

  private async applyRetained(
    jobs: Pool,
    signal: AbortSignal,
    pin:
      | {
          ledgerId: string;
          originId: string;
          through: { cursor: string; digest: string };
        }
      | undefined,
  ): Promise<TombstoneCoverage> {
    const opened = parseCoverage(await this.tombstones.coverage({ signal }));
    if (pin) {
      if (
        opened.ledger_id !== pin.ledgerId ||
        opened.origin_id !== pin.originId ||
        opened.head.cursor !== pin.through.cursor ||
        opened.head.digest !== pin.through.digest
      ) {
        throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
      }
    }
    for await (const record of this.collectRecords(
      opened,
      opened.head,
      signal,
    )) {
      await this.jobQuery(
        jobs,
        "SELECT privacy_restore_intent($1::jsonb, $2::jsonb)",
        [JSON.stringify(record.intent), JSON.stringify(record.receipt)],
      );
    }
    const closed = parseCoverage(await this.tombstones.coverage({ signal }));
    this.sameHead(opened, closed);
    return closed;
  }

  private async *collectRecords(
    coverage: TombstoneCoverage,
    through: { cursor: string; digest: string },
    signal: AbortSignal,
  ): AsyncIterable<TombstoneRecord> {
    let last: TombstoneReceipt | undefined;
    let previous: string | undefined;
    for await (const item of this.tombstones.records({
      through: through.cursor,
      signal,
    })) {
      const intent = parseIntent(item.intent);
      const receipt = parseReceipt(item.receipt);
      if (
        intent.command_key_id !== this.fingerprint ||
        intent.origin_id !== coverage.origin_id ||
        receipt.ledger_id !== coverage.ledger_id ||
        cmpDecimal(receipt.cursor, through.cursor) > 0 ||
        (previous !== undefined && cmpDecimal(receipt.cursor, previous) <= 0)
      ) {
        throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
      }
      previous = receipt.cursor;
      last = receipt;
      yield { intent, receipt };
    }
    if (!last) {
      if (through.cursor !== "0")
        throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
      return;
    }
    if (last.cursor !== through.cursor || last.digest !== through.digest)
      throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
  }

  private sameHead(left: TombstoneCoverage, right: TombstoneCoverage): void {
    if (
      left.ledger_id !== right.ledger_id ||
      left.origin_id !== right.origin_id ||
      left.head.cursor !== right.head.cursor ||
      left.head.digest !== right.head.digest
    ) {
      throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
    }
  }

  private async drain(
    jobs: Pool,
    signal: AbortSignal,
    mode: PurgeMode,
  ): Promise<void> {
    for (let spins = 0; spins < 10000; spins += 1) {
      if (signal.aborted)
        throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
      const claim = await this.claimOne(jobs);
      if (!claim) {
        if ((await this.pendingCount(jobs)) === 0) return;
        throw new DomainError(
          503,
          mode === "replay" ? "PRIVACY_COVERAGE_UNAVAILABLE" : "RETRY_REQUIRED",
        );
      }
      await this.purgeClaim(claim, signal, mode);
    }
    throw new DomainError(503, "RETRY_REQUIRED");
  }

  private async claimOne(jobs: Pool): Promise<Claim | undefined> {
    const rows = await this.jobQuery(
      jobs,
      "SELECT workspace_id, id, fence FROM claim_privacy_job()",
    );
    const row = rowOf(rows[0]);
    if (!row) return undefined;
    const workspaceId = asText(row.workspace_id);
    const id = asText(row.id);
    if (!workspaceId || !id)
      throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
    return {
      workspace_id: uuid(workspaceId),
      id: uuid(id),
      fence: fenceText(row.fence),
    };
  }

  private async pendingCount(jobs: Pool): Promise<number> {
    const rows = await this.jobQuery(
      jobs,
      "SELECT privacy_pending_count() AS pending",
    );
    const pending = rowOf(rows[0])?.pending;
    if (typeof pending === "number") return pending;
    if (typeof pending === "string" && /^\d+$/.test(pending))
      return Number(pending);
    throw new DomainError(503, "PRIVACY_COVERAGE_UNAVAILABLE");
  }

  private async jobQuery(
    jobs: Pool,
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<unknown[]> {
    const client = await jobs.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('statement_timeout','5000',true), set_config('idle_in_transaction_session_timeout','10000',true)",
      );
      const result = await client.query(sql, bind(params));
      await client.query("COMMIT");
      return result.rows as unknown[];
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* release still returns the client */
      }
      throw error;
    } finally {
      client.release();
    }
  }

  private async purgeClaim(
    claim: Claim,
    signal: AbortSignal,
    mode: PurgeMode,
  ): Promise<void> {
    const controller = new AbortController();
    const onParent = () => controller.abort();
    signal.addEventListener("abort", onParent);
    const stopHeartbeat = this.armHeartbeat(claim, controller);
    try {
      await this.purgeLoop(claim, controller.signal, mode);
    } catch (error) {
      if (controller.signal.aborted && !signal.aborted) return;
      if (
        error instanceof DomainError &&
        (error.code === "STORAGE_UNAVAILABLE" ||
          error.code === "RETRY_REQUIRED")
      ) {
        await this.failIfCurrent(claim, error.code);
        throw error;
      }
      if (error instanceof DomainError) throw error;
      await this.failIfCurrent(claim, "RETRY_REQUIRED");
      throw new DomainError(503, "RETRY_REQUIRED");
    } finally {
      await stopHeartbeat();
      signal.removeEventListener("abort", onParent);
    }
  }

  private async purgeLoop(
    claim: Claim,
    signal: AbortSignal,
    mode: PurgeMode,
  ): Promise<void> {
    let previous = "";
    let same = 0;
    for (let stepIndex = 0; stepIndex < 100000; stepIndex += 1) {
      if (signal.aborted) throw new DomainError(503, "RETRY_REQUIRED");
      if (mode === "worker" && (await this.isBlocked())) {
        throw new DomainError(503, "RETRY_REQUIRED");
      }
      await this.reconcileAccounting(claim.workspace_id);
      const step = await this.purgeStep(claim);
      if (step.completed || step.phase === "done") return;
      if (step.phase === "drain") throw new DomainError(503, "RETRY_REQUIRED");
      const queued = await this.pendingQueue(claim);
      if (step.phase === "queue" || queued.length > 0) {
        if (!this.options.queue) throw new DomainError(503, "RETRY_REQUIRED");
        await this.drainQueue(claim, signal);
        continue;
      }
      const keys = await this.deletionKeys(claim);
      const marker = `${step.phase}:${step.processed}:${keys[0] ?? ""}:${keys.length}`;
      if (marker === previous) {
        same += 1;
        if (same >= 2) throw new DomainError(503, "RETRY_REQUIRED");
      } else {
        same = 0;
        previous = marker;
      }
      for (const key of keys) {
        if (signal.aborted) throw new DomainError(503, "RETRY_REQUIRED");
        if (mode === "worker" && (await this.isBlocked())) {
          throw new DomainError(503, "RETRY_REQUIRED");
        }
        if (!(await this.jobCurrent(claim))) return;
        await this.deleteKey(claim.workspace_id, key, signal);
        await withTenant(this.pool, claim.workspace_id, async (tx) => {
          await tx.query(
            "SELECT privacy_object_done($1::uuid, $2::integer, $3::text)",
            bind([claim.id, claim.fence, key]),
          );
        });
      }
    }
    throw new DomainError(503, "RETRY_REQUIRED");
  }

  private async reconcileAccounting(workspaceId: string) {
    const ids = await withTenant(
      this.pool,
      workspaceId,
      async (tx) =>
        (
          await tx.query(
            "SELECT run_id FROM ai_usage_intents WHERE state='pending' AND kind IN('settle','release') ORDER BY run_id LIMIT 100",
          )
        ).rows,
    );
    for (const { run_id: id } of ids)
      await withTenant(this.pool, workspaceId, async (tx) => {
        const accounts = await this.budget.reservationAccounts(tx, id);
        if (!accounts.length) return;
        const ctx = await this.budget.lockUsageAccounts(tx, accounts);
        const intent = (
          await tx.query(
            "SELECT kind,payload FROM ai_usage_intents WHERE run_id=$1 AND state='pending' FOR UPDATE",
            [id],
          )
        ).rows[0];
        if (!intent) return;
        if (intent.kind === "settle")
          await this.budget.settleUsage(ctx, id, intent.payload);
        else if (intent.kind === "release")
          await this.budget.releaseUsage(ctx, id, intent.payload.proof);
        else return;
        await tx.query(
          "UPDATE ai_call_ledger SET state=$2 WHERE run_id=$1 AND state IN('reserved','unknown')",
          [id, intent.kind === "settle" ? "used" : "released"],
        );
        await tx.query(
          "UPDATE ai_usage_intents SET state='applied',applied_at=now() WHERE run_id=$1",
          [id],
        );
      });
  }

  private async purgeStep(claim: Claim): Promise<{
    completed: boolean;
    phase: string;
    processed: number;
  }> {
    return withTenant(this.pool, claim.workspace_id, async (tx) => {
      const payload = rowOf(
        (
          await tx.query(
            "SELECT privacy_purge_step($1::uuid, $2::integer) AS step",
            bind([claim.id, claim.fence]),
          )
        ).rows[0],
      )?.step;
      const step = rowOf(
        typeof payload === "string"
          ? (JSON.parse(payload) as unknown)
          : payload,
      );
      const phase = step ? asText(step.phase) : undefined;
      if (!step || !phase || typeof step.completed !== "boolean") {
        throw new DomainError(503, "RETRY_REQUIRED");
      }
      return {
        completed: step.completed,
        phase,
        processed: processedOf(step.processed),
      };
    });
  }

  private async pendingQueue(claim: Claim): Promise<string[]> {
    return withTenant(this.pool, claim.workspace_id, async (tx) => {
      const rows = (
        await tx.query(
          "SELECT event_id::text AS event_id FROM privacy_pending_queue($1::uuid, $2::integer)",
          bind([claim.id, claim.fence]),
        )
      ).rows;
      return rows.map((item) => {
        const eventId = asText(rowOf(item)?.event_id);
        if (!eventId || !UUID_RE.test(eventId)) {
          throw new DomainError(503, "RETRY_REQUIRED");
        }
        return eventId;
      });
    });
  }

  private async drainQueue(claim: Claim, signal: AbortSignal): Promise<void> {
    const queue = this.options.queue;
    if (!queue) throw new DomainError(503, "RETRY_REQUIRED");
    const ids = await this.pendingQueue(claim);
    for (const eventId of ids) {
      if (signal.aborted) throw new DomainError(503, "RETRY_REQUIRED");
      if (!(await this.jobCurrent(claim))) return;
      try {
        await this.externalOperation(
          claim.workspace_id,
          signal,
          (inner) =>
            queue.deleteEvent({
              workspaceId: claim.workspace_id,
              eventId,
              signal: inner,
            }),
          "RETRY_REQUIRED",
        );
      } catch (error) {
        if (error instanceof DomainError) throw error;
        throw new DomainError(503, "RETRY_REQUIRED");
      }
      await withTenant(this.pool, claim.workspace_id, async (tx) => {
        await tx.query(
          "SELECT privacy_queue_done($1::uuid, $2::integer, $3::uuid)",
          bind([claim.id, claim.fence, eventId]),
        );
      });
    }
  }

  private async deletionKeys(claim: Claim): Promise<string[]> {
    return withTenant(this.pool, claim.workspace_id, async (tx) => {
      const rows = (
        await tx.query(
          "SELECT object_key FROM privacy_pending_objects($1::uuid,$2::integer)",
          bind([claim.id, claim.fence]),
        )
      ).rows;
      return rows.map((item) => {
        const key = asText(rowOf(item)?.object_key);
        if (!key) throw new DomainError(503, "STORAGE_UNAVAILABLE");
        return key;
      });
    });
  }

  private async jobCurrent(claim: Claim): Promise<boolean> {
    return withTenant(this.pool, claim.workspace_id, async (tx) => {
      const value = rowOf(
        (
          await tx.query(
            "SELECT privacy_job_current($1::uuid, $2::integer) AS ok",
            bind([claim.id, claim.fence]),
          )
        ).rows[0],
      )?.ok;
      return value === true;
    });
  }

  private async failIfCurrent(claim: Claim, code: FailCode): Promise<void> {
    await withTenant(this.pool, claim.workspace_id, async (tx) => {
      const value = rowOf(
        (
          await tx.query(
            "SELECT privacy_job_current($1::uuid, $2::integer) AS ok",
            bind([claim.id, claim.fence]),
          )
        ).rows[0],
      )?.ok;
      if (value !== true) return;
      await tx.query(
        "SELECT privacy_job_fail($1::uuid, $2::integer, $3::text)",
        bind([claim.id, claim.fence, code]),
      );
    });
  }

  private async isBlocked(): Promise<boolean> {
    if (!this.options.blocked) return false;
    return Boolean(await this.options.blocked());
  }

  private async deleteKey(
    workspaceId: string,
    key: string,
    parent: AbortSignal,
  ): Promise<void> {
    let safe: string;
    try {
      safe = validateStorageKey(key);
    } catch {
      throw new DomainError(503, "STORAGE_UNAVAILABLE");
    }
    await this.externalOperation(
      workspaceId,
      parent,
      (signal) => this.storage.delete(safe, { signal }),
      "STORAGE_UNAVAILABLE",
    );
  }

  private async externalOperation(
    workspaceId: string,
    parent: AbortSignal,
    run: (signal: AbortSignal) => Promise<void>,
    unavailable: FailCode,
  ): Promise<void> {
    if (
      parent.aborted ||
      this.external.size >= 2 ||
      this.externalWorkspaces.has(workspaceId)
    )
      throw new DomainError(503, "RETRY_REQUIRED");
    this.externalWorkspaces.add(workspaceId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    const onParent = () => controller.abort();
    if (parent.aborted) controller.abort();
    else parent.addEventListener("abort", onParent, { once: true });
    let raw: Promise<void>;
    try {
      raw = run(controller.signal);
      if (raw == null || typeof raw.then !== "function") {
        raw = Promise.resolve(raw);
      }
    } catch (error) {
      raw = Promise.reject(error);
    }
    let decided = false;
    let succeeded = false;
    let wake: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const finish = (ok: boolean) => {
      if (decided) return;
      decided = true;
      succeeded = ok;
      wake();
    };
    const onAbort = () => finish(false);
    if (controller.signal.aborted) finish(false);
    else controller.signal.addEventListener("abort", onAbort, { once: true });
    const tracked = raw.then(
      () => {
        finish(!controller.signal.aborted && !parent.aborted);
      },
      () => {
        finish(false);
      },
    );
    this.external.add(tracked);
    void tracked.finally(() => {
      this.external.delete(tracked);
      this.externalWorkspaces.delete(workspaceId);
    });
    try {
      await gate;
      if (!succeeded || controller.signal.aborted || parent.aborted) {
        throw new DomainError(
          503,
          parent.aborted ? "RETRY_REQUIRED" : unavailable,
        );
      }
    } finally {
      clearTimeout(timer);
      parent.removeEventListener("abort", onParent);
      controller.signal.removeEventListener("abort", onAbort);
    }
  }

  private armHeartbeat(
    claim: Claim,
    controller: AbortController,
  ): () => Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: Promise<void> | undefined;
    let stopped = false;
    const schedule = () => {
      if (stopped) return;
      timer = setTimeout(() => {
        if (stopped || pending) return;
        pending = this.heartbeat(claim)
          .then((ok) => {
            pending = undefined;
            if (stopped) return;
            if (!ok) {
              stopped = true;
              controller.abort();
              return;
            }
            schedule();
          })
          .catch(() => {
            pending = undefined;
            stopped = true;
            controller.abort();
          });
      }, 4_000);
    };
    schedule();
    return async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      await pending;
    };
  }

  private async heartbeat(claim: Claim): Promise<boolean> {
    return withTenant(this.pool, claim.workspace_id, async (tx) => {
      const value = rowOf(
        (
          await tx.query(
            "SELECT privacy_heartbeat($1::uuid, $2::integer) AS ok",
            bind([claim.id, claim.fence]),
          )
        ).rows[0],
      )?.ok;
      return value === true;
    });
  }

  private occupy<T>(
    parent: AbortSignal | undefined,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.stopped)
      return Promise.reject(new DomainError(503, "PRIVACY_UNAVAILABLE"));
    const controller = new AbortController();
    const onParent = () => controller.abort();
    if (parent?.aborted) controller.abort();
    else parent?.addEventListener("abort", onParent);
    const token = randomUUID();
    this.active.set(token, controller);
    const work = fn(controller.signal).finally(() => {
      parent?.removeEventListener("abort", onParent);
      this.active.delete(token);
    });
    this.inflight.add(work);
    void work.then(
      () => this.inflight.delete(work),
      () => this.inflight.delete(work),
    );
    return work;
  }
}
