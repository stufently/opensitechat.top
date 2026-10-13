import { Pool } from "pg";
import { PgBoss } from "pg-boss";

const QUEUE = "osc-events";
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_JOBS = 100;
const DEADLINE_MS = 10_000;

export class TimeoutError extends Error {
  constructor(message = "Privacy queue cleaner timed out") {
    super(message);
    this.name = "TimeoutError";
  }
}

export type PrivacyQueuePort = {
  deleteEvent(input: {
    workspaceId: string;
    eventId: string;
    signal?: AbortSignal;
  }): Promise<void>;
};

type JobData = {
  workspace_id?: unknown;
  event_id?: unknown;
};

export class PrivacyQueueCleaner implements PrivacyQueuePort {
  private boss: PgBoss;
  private pool: Pool;
  private pending = new Set<Promise<void>>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private starting: Promise<void> | null = null;
  private stopping = false;
  private listening = false;

  constructor(jobUrl: string) {
    this.pool = new Pool({
      connectionString: jobUrl,
      max: 2,
      connectionTimeoutMillis: 5000,
      statement_timeout: 5000,
      query_timeout: 6000,
    });
    this.pool.on("error", () => {});
    this.boss = new PgBoss({
      schema: "pgboss",
      createSchema: false,
      migrate: true,
      schedule: false,
      supervise: false,
      db: {
        executeSql: (text: string, values?: unknown[]) =>
          this.pool.query(text, values),
      },
    });
  }

  async start() {
    if (this.stopping) throw new Error("Privacy queue cleaner is stopped");
    this.starting ??= this.track(this.open());
    await this.starting;
  }

  async deleteEvent(input: {
    workspaceId: string;
    eventId: string;
    signal?: AbortSignal;
  }) {
    if (this.stopping) throw new Error("Privacy queue cleaner is stopped");
    await this.track(this.remove(input));
  }

  async stop() {
    this.stopping = true;
    const failures: unknown[] = [];
    try {
      failures.push(...(await this.deadline(this.drain(), DEADLINE_MS)));
    } catch (error) {
      failures.push(error);
    }
    try {
      await this.deadline(
        this.boss.stop({ graceful: true, timeout: 5000 }),
        DEADLINE_MS,
      );
    } catch (error) {
      failures.push(error);
    }
    try {
      await this.deadline(this.pool.end(), DEADLINE_MS);
    } catch (error) {
      failures.push(error);
    }
    this.clearTimers();
    const timeout = failures.find(
      (error): error is TimeoutError => error instanceof TimeoutError,
    );
    if (timeout) {
      const rest = failures.filter((error) => error !== timeout);
      if (rest.length)
        timeout.cause = new AggregateError(
          rest,
          "Privacy queue cleaner stop failed",
        );
      throw timeout;
    }
    if (failures.length)
      throw new AggregateError(failures, "Privacy queue cleaner stop failed");
  }

  private async open() {
    if (!this.listening) {
      this.boss.on("error", () => {});
      this.listening = true;
    }
    await this.boss.start();
    await this.boss.createQueue(QUEUE);
  }

  private async drain() {
    const failures: unknown[] = [];
    while (this.pending.size) {
      const batch = [...this.pending];
      const settled = await Promise.allSettled(batch);
      for (const item of settled) {
        if (item.status === "rejected") failures.push(item.reason);
      }
    }
    return failures;
  }

  private async remove(input: {
    workspaceId: string;
    eventId: string;
    signal?: AbortSignal;
  }) {
    const { workspaceId, eventId, signal } = input;
    this.throwIfAborted(signal);
    if (!UUID.test(workspaceId) || !UUID.test(eventId))
      throw new Error("Privacy queue identifier rejected");
    const found = await this.boss.findJobs<JobData>(QUEUE, { key: eventId });
    this.throwIfAborted(signal);
    if (found.length > MAX_JOBS)
      throw new Error("Privacy queue delete exceeds invariant");
    const ids: string[] = [];
    for (const job of found) {
      const singleton = job.singletonKey;
      if (
        !job.id ||
        (singleton != null && singleton !== eventId) ||
        !exactPayload(job.data, workspaceId, eventId)
      )
        throw new Error("Privacy queue job rejected");
      ids.push(job.id);
    }
    if (!ids.length) return;
    this.throwIfAborted(signal);
    try {
      await this.boss.deleteJob(QUEUE, ids);
    } catch (error) {
      this.throwIfAborted(signal);
      const left = await this.boss.findJobs<JobData>(QUEUE, { key: eventId });
      this.throwIfAborted(signal);
      if (left.length === 0) return;
      throw error;
    }
    this.throwIfAborted(signal);
    const left = await this.boss.findJobs<JobData>(QUEUE, { key: eventId });
    this.throwIfAborted(signal);
    if (left.length !== 0) throw new Error("Privacy queue delete unresolved");
  }

  private throwIfAborted(signal?: AbortSignal) {
    if (!signal?.aborted) return;
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("Privacy queue delete aborted");
  }

  private deadline<T>(work: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new TimeoutError("Privacy queue cleaner timed out"));
      }, ms);
      this.timers.add(timer);
    });
    void work.catch(() => {});
    return Promise.race([work, timeout]).finally(() => {
      clearTimeout(timer);
      this.timers.delete(timer);
    });
  }

  private clearTimers() {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  private track(work: Promise<void>) {
    const tracked = work.finally(() => {
      this.pending.delete(tracked);
    });
    this.pending.add(tracked);
    return tracked;
  }
}

function exactPayload(
  data: unknown,
  workspaceId: string,
  eventId: string,
): boolean {
  if (data === null || typeof data !== "object" || Array.isArray(data))
    return false;
  const record = data as Record<string, unknown>;
  const keys = Object.keys(record);
  return (
    keys.length === 2 &&
    keys.includes("workspace_id") &&
    keys.includes("event_id") &&
    record.workspace_id === workspaceId &&
    record.event_id === eventId
  );
}
