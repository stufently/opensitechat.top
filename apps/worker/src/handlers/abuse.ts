import type { Pool } from "pg";
import { withTenant } from "../../../../packages/db/src/tenant-transaction.js";
export class AbuseMaintenanceWorker {
  private stopping = false;
  private pending?: Promise<void>;
  constructor(
    private jobs: Pool,
    private tenants: Pool,
    private blocked: () => Promise<boolean>,
  ) {}
  tick(): Promise<void> {
    if (this.stopping || this.pending) return this.pending ?? Promise.resolve();
    const task = this.run().finally(() => {
      this.pending = undefined;
    });
    this.pending = task;
    return task;
  }
  private async run() {
    if ((await this.blocked()) || this.stopping) return;
    const due = await this.jobs.query<{ workspace_id: string }>(
      "SELECT * FROM due_abuse_workspaces(40)",
    );
    for (const row of due.rows) {
      if (this.stopping || (await this.blocked())) break;
      await withTenant(this.tenants, row.workspace_id, (tx) =>
        tx.query("SELECT abuse_admission_maintain()"),
      );
    }
  }
  async stop() {
    this.stopping = true;
    await this.pending;
  }
}
export function startAbuseMaintenanceWorker(
  jobs: Pool,
  tenants: Pool,
  blocked: () => Promise<boolean>,
) {
  const worker = new AbuseMaintenanceWorker(jobs, tenants, blocked);
  const timer = setInterval(
    () =>
      void worker
        .tick()
        .catch(() => console.error("Admission maintenance failed")),
    60_000,
  );
  return {
    worker,
    async stop() {
      clearInterval(timer);
      await worker.stop();
    },
  };
}
