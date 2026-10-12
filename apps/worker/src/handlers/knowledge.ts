import type { Pool } from "pg";

type ImportExecutor = {
  execute(workspaceId: string, id: string, signal?: AbortSignal): Promise<void>;
};

export class KnowledgeImportWorker {
  private pending = new Map<
    string,
    { workspaceId: string; controller: AbortController; promise: Promise<void> }
  >();
  private selecting?: Promise<void>;
  private stopping = false;
  constructor(
    private jobs: Pool,
    private service: ImportExecutor,
  ) {}

  tick(): Promise<void> {
    if (this.stopping || this.selecting || this.pending.size >= 2)
      return Promise.resolve();
    const task = this.select().finally(() => {
      this.selecting = undefined;
    });
    this.selecting = task;
    return task;
  }

  private async select() {
    const workspaces = new Set(
      [...this.pending.values()].map((x) => x.workspaceId),
    );
    const due = await this.jobs.query(
      "SELECT * FROM due_knowledge_imports($1,$2::uuid[])",
      [100, [...workspaces]],
    );
    for (const item of due.rows as { workspace_id: string; ref_id: string }[]) {
      if (this.stopping || this.pending.size >= 2) break;
      if (this.pending.has(item.ref_id) || workspaces.has(item.workspace_id))
        continue;
      const controller = new AbortController();
      const promise = Promise.resolve()
        .then(() => {
          if (!this.stopping)
            return this.service.execute(
              item.workspace_id,
              item.ref_id,
              controller.signal,
            );
        })
        .catch(() => {
          // Durable lease or terminal state determines recovery; never print provider data.
        })
        .finally(() => {
          this.pending.delete(item.ref_id);
        });
      this.pending.set(item.ref_id, {
        workspaceId: item.workspace_id,
        controller,
        promise,
      });
      workspaces.add(item.workspace_id);
    }
  }

  async stop() {
    this.stopping = true;
    for (const item of this.pending.values()) item.controller.abort();
    await this.selecting?.catch(() => {});
    await Promise.allSettled([...this.pending.values()].map((x) => x.promise));
  }
}

export function startKnowledgeImportWorker(
  jobs: Pool,
  service: ImportExecutor,
) {
  const worker = new KnowledgeImportWorker(jobs, service);
  const timer = setInterval(() => {
    void worker.tick().catch(() => {
      console.error("Knowledge import scheduling failed");
    });
  }, 500);
  return {
    worker,
    async stop() {
      clearInterval(timer);
      await worker.stop();
    },
  };
}
