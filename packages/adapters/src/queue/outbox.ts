import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { PgBoss, type JobResult } from "pg-boss";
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
export class OutboxDispatcher {
  private boss: PgBoss;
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
  }
  async stop() {
    await this.boss.stop();
  }
  async dispatchBatch(limit = 100) {
    const claimed = (
      await this.jobs.query(
        "WITH picked AS(SELECT event_id FROM outbox_index WHERE (state='pending'OR(state='leased'AND lease_until<now()))AND available_at<=now()ORDER BY available_at FOR UPDATE SKIP LOCKED LIMIT $1)UPDATE outbox_index o SET state='leased',lease_until=now()+interval'30 seconds',fence=o.fence+1,attempts=o.attempts+1 FROM picked WHERE o.event_id=picked.event_id RETURNING o.*",
        [limit],
      )
    ).rows;
    for (const item of claimed) {
      try {
        const event = await withTenant(
          this.tenant,
          item.workspace_id,
          async (tx) =>
            (
              await tx.query("SELECT * FROM outbox_events WHERE id=$1", [
                item.event_id,
              ])
            ).rows[0],
        );
        if (!event) {
          await this.jobs.query(
            "UPDATE outbox_index SET state='done',lease_until=NULL WHERE event_id=$1 AND fence=$2",
            [item.event_id, item.fence],
          );
          continue;
        }
        await this.boss.send(
          "osc-events",
          { workspace_id: item.workspace_id, event_id: item.event_id },
          { singletonKey: item.event_id, expireInSeconds: 30, retryLimit: 5 },
        );
        await this.jobs.query("SELECT pg_notify('osc_realtime',$1)", [
          JSON.stringify({
            workspace_id: item.workspace_id,
            conversation_id: item.aggregate_id,
            event_id: item.event_id,
          }),
        ]);
        await withTenant(this.tenant, item.workspace_id, async (tx) => {
          await tx.query("SELECT acknowledge_outbox($1,$2)", [
            item.event_id,
            item.fence,
          ]);
        });
      } catch {
        await this.jobs.query(
          "UPDATE outbox_index SET state='pending',available_at=now()+interval'5 seconds'WHERE event_id=$1 AND fence=$2",
          [item.event_id, item.fence],
        );
      }
    }
    return claimed.length;
  }
  async consume(handler: (tx: TenantTx, event: any) => Promise<void>) {
    await this.boss.work(
      "osc-events",
      {
        batchSize: 100,
        localConcurrency: 2,
        pollingIntervalSeconds: 0.5,
        burstWhenBatchFull: true,
        perJobResults: true,
      },
      async (items) => {
        const results: JobResult[] = [];
        for (const job of items) {
          const d = job.data as { workspace_id: string; event_id: string };
          try {
            await withTenant(this.tenant, d.workspace_id, async (tx) => {
              const receipt = await tx.query(
                "INSERT INTO event_consumptions(workspace_id,event_id,consumer)VALUES($1,$2,'domain')ON CONFLICT DO NOTHING RETURNING event_id",
                [d.workspace_id, d.event_id],
              );
              if (!receipt.rows.length) return;
              const event = (
                await tx.query("SELECT * FROM outbox_events WHERE id=$1", [
                  d.event_id,
                ])
              ).rows[0];
              if (event) await handler(tx, event);
            });
            results.push({ id: job.id, status: "completed" });
          } catch {
            results.push({
              id: job.id,
              status: "failed",
              output: { code: "DOMAIN_EVENT_FAILED" },
            });
          }
        }
        return results;
      },
    );
  }
}
