import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { PgBoss, type Db } from "pg-boss";
import {
  withTenant,
  type TenantTx,
} from "../../../db/src/tenant-transaction.js";
export async function enqueueEvent(
  tx: TenantTx,
  event: {
    id?: string;
    type: string;
    aggregate_id: string;
    payload?: Record<string, unknown>;
    dedupe_key?: string;
  },
) {
  const id = event.id ?? randomUUID();
  await tx.query(
    "INSERT INTO outbox_events(id,workspace_id,aggregate_id,event_type,dedupe_key,payload)VALUES($1,$2,$3,$4,$5,$6)ON CONFLICT(workspace_id,dedupe_key)DO NOTHING",
    [
      id,
      tx.workspaceId,
      event.aggregate_id,
      event.type,
      event.dedupe_key ?? id,
      JSON.stringify(event.payload ?? {}),
    ],
  );
  return id;
}
class TenantConnectionError extends Error {
  constructor(error: Error) {
    super("Tenant connection failed", { cause: error });
  }
}
type QueueTransaction = Awaited<
  ReturnType<NonNullable<Db["beginTransaction"]>>
>;
export class OutboxDispatcher {
  private boss: PgBoss;
  private stopping = true;
  private consumerLoops: Promise<void>[] = [];
  private waits = new Set<() => void>();
  private dispatches = new Set<Promise<number>>();
  constructor(
    private tenant: Pool,
    private jobs: Pool,
    url: string,
  ) {
    this.boss = new PgBoss({
      connectionString: url,
      schema: "pgboss",
      createSchema: false,
    });
  }
  async start() {
    this.boss.on("error", () => {});
    await this.boss.start();
    await this.boss.createQueue("osc-events");
    this.stopping = false;
  }
  async stop() {
    this.stopping = true;
    for (const wake of this.waits) wake();
    await Promise.all(this.consumerLoops);
    await Promise.allSettled([...this.dispatches]);
    this.consumerLoops = [];
    await this.boss.stop();
  }
  async dispatchBatch(limit = 100) {
    if (this.stopping) throw new Error("Outbox dispatcher is stopped");
    const pending = this.dispatchTransaction(limit);
    this.dispatches.add(pending);
    try {
      return await pending;
    } finally {
      this.dispatches.delete(pending);
    }
  }
  private async dispatchTransaction(limit: number) {
    if (!Number.isFinite(limit)) throw new Error("Invalid outbox batch limit");
    const client = await this.jobs.connect();
    let clientError: Error | undefined,
      discard = false;
    const onError = (error: Error) => {
      clientError = error;
    };
    client.on("error", onError);
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('statement_timeout','5000',true),set_config('idle_in_transaction_session_timeout','10000',true),set_config('transaction_timeout','10000',true)",
      );
      const claimed = (
        await client.query(
          "WITH picked AS(SELECT event_id FROM outbox_index WHERE (state='pending'OR(state='leased'AND lease_until<now()))AND available_at<=now()ORDER BY available_at FOR UPDATE SKIP LOCKED LIMIT $1)UPDATE outbox_index o SET state='leased',lease_until=now()+interval'30 seconds',fence=o.fence+1,attempts=o.attempts+1 FROM picked WHERE o.event_id=picked.event_id RETURNING o.*",
          [Math.min(100, Math.max(0, Math.trunc(limit)))],
        )
      ).rows;
      const db = {
        executeSql: (sql: string, values?: unknown[]) =>
          client.query(sql, values),
      };
      for (const item of claimed) {
        await this.boss.send(
          "osc-events",
          { workspace_id: item.workspace_id, event_id: item.event_id },
          {
            singletonKey: item.event_id,
            expireInSeconds: 30,
            retryLimit: 5,
            // pg-boss schedules retries from queue transaction start, so the
            // base must exceed the eight-second transaction bound.
            retryDelay: 10,
            retryBackoff: true,
            retryDelayMax: 30,
            db,
          },
        );
        const acknowledged = await client.query(
          "SELECT acknowledge_outbox_job($1,$2)AS acknowledged",
          [item.event_id, item.fence],
        );
        if (!acknowledged.rows[0]?.acknowledged)
          throw new Error("Outbox acknowledgement rejected");
        await client.query("SELECT pg_notify('osc_realtime',$1)", [
          JSON.stringify({
            workspace_id: item.workspace_id,
            conversation_id: item.aggregate_id,
            event_id: item.event_id,
          }),
        ]);
      }
      if (clientError) throw clientError;
      await client.query("COMMIT");
      return claimed.length;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {
        discard = true;
      });
      throw error;
    } finally {
      client.release(discard || Boolean(clientError));
      client.removeListener("error", onError);
    }
  }
  async consume(handler: (tx: TenantTx, event: any) => Promise<void>) {
    if (this.stopping) throw new Error("Outbox dispatcher is stopped");
    if (this.consumerLoops.length)
      throw new Error("Outbox consumer is already running");
    if (!this.boss.getDb().beginTransaction)
      throw new Error("Transactional queue adapter required");
    this.consumerLoops = [this.consumeLoop(handler), this.consumeLoop(handler)];
  }
  private async waitForPoll() {
    if (this.stopping) return;
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.waits.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, 500);
      this.waits.add(wake);
    });
  }
  private async handleTenantJob(
    workspaceId: string,
    eventId: string,
    handler: (tx: TenantTx, event: any) => Promise<void>,
    batchSignal: AbortSignal,
  ) {
    let client: PoolClient | undefined;
    let connectionError: TenantConnectionError | undefined;
    const abort = new AbortController();
    const onBatchAbort = () => abort.abort(batchSignal.reason);
    const onClientError = (error: Error) => {
      connectionError = new TenantConnectionError(error);
      abort.abort(connectionError);
    };
    batchSignal.addEventListener("abort", onBatchAbort, { once: true });
    if (batchSignal.aborted) onBatchAbort();
    // withTenant retains ownership of BEGIN/context/COMMIT/ROLLBACK/release. Attach
    // the checked-out client's error listener before its first SQL, then remove it
    // after withTenant releases it. A disconnect must not crash the worker process.
    const scopedPool = {
      connect: async () => {
        client = await this.tenant.connect();
        client.on("error", onClientError);
        return client;
      },
    } as Pool;
    try {
      await withTenant(scopedPool, workspaceId, async (tx) => {
        let open = true;
        const guarded = new Proxy(tx, {
          get(target, key) {
            const value = Reflect.get(target, key);
            if (typeof value !== "function") return value;
            return (...args: unknown[]) => {
              if (!open)
                throw new Error("Tenant handler transaction is closed");
              return Reflect.apply(value, target, args);
            };
          },
        });
        const timer = setTimeout(
          () => abort.abort(new Error("Tenant handler deadline exceeded")),
          5000,
        );
        let rejectAbort!: (reason: unknown) => void;
        const interrupted = new Promise<never>((_resolve, reject) => {
          rejectAbort = reject;
        });
        const onAbort = () => rejectAbort(abort.signal.reason);
        abort.signal.addEventListener("abort", onAbort, { once: true });
        try {
          if (abort.signal.aborted) onAbort();
          await Promise.race([
            interrupted,
            (async () => {
              if (abort.signal.aborted) throw abort.signal.reason;
              const receipt = await guarded.query(
                "INSERT INTO event_consumptions(workspace_id,event_id,consumer)VALUES($1,$2,'domain')ON CONFLICT DO NOTHING RETURNING event_id",
                [workspaceId, eventId],
              );
              if (!receipt.rows.length) return;
              const event = (
                await guarded.query("SELECT * FROM outbox_events WHERE id=$1", [
                  eventId,
                ])
              ).rows[0];
              if (event) await handler(guarded, event);
            })(),
          ]);
        } finally {
          open = false;
          clearTimeout(timer);
          abort.signal.removeEventListener("abort", onAbort);
        }
      });
    } catch (error) {
      throw connectionError ?? error;
    } finally {
      client?.removeListener("error", onClientError);
      batchSignal.removeEventListener("abort", onBatchAbort);
    }
  }
  private async consumeLoop(
    handler: (tx: TenantTx, event: any) => Promise<void>,
  ) {
    while (!this.stopping) {
      let transaction: QueueTransaction | undefined,
        receivedJob = false;
      const deadline = new AbortController();
      const timer = setTimeout(
        () => deadline.abort(new Error("Queue job deadline exceeded")),
        8000,
      );
      try {
        transaction = await this.boss.getDb().beginTransaction!();
        const db = transaction.db;
        await db.executeSql(
          "SELECT set_config('statement_timeout','5000',true),set_config('idle_in_transaction_session_timeout','10000',true),set_config('transaction_timeout','10000',true)",
        );
        if (this.stopping) throw new Error("Queue consumer stopping");
        const items = await this.boss.fetch<{
          workspace_id: string;
          event_id: string;
        }>("osc-events", { batchSize: 1, includeMetadata: true, db });
        for (const job of items) {
          if (deadline.signal.aborted) throw deadline.signal.reason;
          let failed = false;
          try {
            await this.handleTenantJob(
              job.data.workspace_id,
              job.data.event_id,
              handler,
              deadline.signal,
            );
          } catch (error) {
            // A failed backend cannot execute domain work; restore the claim
            // rather than consuming a poison retry or delaying healthy recovery.
            if (error instanceof TenantConnectionError) throw error;
            failed = true;
          }
          if (deadline.signal.aborted) throw deadline.signal.reason;
          const result = failed
            ? await this.boss.fail(
                "osc-events",
                job,
                { code: "DOMAIN_EVENT_FAILED" },
                { db },
              )
            : await this.boss.complete("osc-events", job, undefined, { db });
          if (!("affected" in result) || result.affected !== 1)
            throw new Error("Queue attempt settlement rejected");
        }
        if (deadline.signal.aborted) throw deadline.signal.reason;
        await transaction.commit();
        receivedJob = items.length > 0;
      } catch {
        // Only tenant-handler failures settle an individual job. Queue/connection/fence
        // failures roll back the entire claim; no settlement runs outside this transaction.
        await transaction?.rollback();
      } finally {
        clearTimeout(timer);
      }
      if (!receivedJob) await this.waitForPoll();
    }
  }
}
