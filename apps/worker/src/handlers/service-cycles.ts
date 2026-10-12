import type { Pool } from "pg";
type Scanner = { scanWorkspace(workspaceId: string): Promise<number> };
export class ServiceCycleWorker {
  private selecting?: Promise<void>;
  private pending = new Map<string, Promise<void>>();
  private stopping = false;
  constructor(
    private jobs: Pool,
    private scanner: Scanner,
    private blocked: () => Promise<boolean>,
    private kind: "assignment" | "sla" = "assignment",
  ) {}
  tick(): Promise<void> {
    if (this.stopping || this.selecting || this.pending.size >= 2)
      return Promise.resolve();
    this.selecting = this.select().finally(() => {
      this.selecting = undefined;
    });
    return this.selecting;
  }
  private async select() {
    if ((await this.blocked()) || this.stopping) return;
    const due = await this.jobs.query(
      "SELECT * FROM due_service_workspaces($1,$2::uuid[],$3)",
      [100, [...this.pending.keys()], this.kind],
    );
    const workspaces = [
      ...new Set(
        (due.rows as { workspace_id: string }[]).map((row) => row.workspace_id),
      ),
    ].slice(0, 100);
    let next = 0;
    const lane = async () => {
      while (!this.stopping && next < workspaces.length) {
        if ((await this.blocked()) || this.stopping) return;
        const workspaceId = workspaces[next++];
        if (!workspaceId) return;
        const task = Promise.resolve()
          .then(() => {
            if (!this.stopping) return this.scanner.scanWorkspace(workspaceId);
          })
          .then(
            () => {},
            () => {
              console.error("Service cycle scan failed");
            },
          )
          .finally(() => {
            this.pending.delete(workspaceId);
          });
        this.pending.set(workspaceId, task);
        await task;
      }
    };
    await Promise.all([lane(), lane()]);
  }
  async stop() {
    this.stopping = true;
    await this.selecting?.catch(() => {});
    await Promise.allSettled([...this.pending.values()]);
  }
}
export function startServiceCycleWorker(
  jobs: Pool,
  scanner: Scanner,
  blocked: () => Promise<boolean>,
  interval: number,
  kind: "assignment" | "sla",
) {
  const worker = new ServiceCycleWorker(jobs, scanner, blocked, kind);
  const timer = setInterval(() => {
    void worker.tick().catch(() => {
      console.error("Service scheduling failed");
    });
  }, interval);
  return {
    worker,
    async stop() {
      clearInterval(timer);
      await worker.stop();
    },
  };
}
