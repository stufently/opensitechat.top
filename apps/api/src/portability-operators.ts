import type { Pool } from "pg";
import {
  DomainError,
  type Member,
} from "../../../packages/contracts/src/common.js";
import { withTenant } from "../../../packages/db/src/tenant-transaction.js";

/** Fixed metadata capabilities. No business payload or private job receipt leaves SQL. */
export class PortabilityOperators {
  private readonly pending = new Set<Promise<unknown>>();
  private stopping = false;
  constructor(private readonly tenants: Pool) {}

  overview(actor: Member): Promise<unknown> {
    return this.owned(() =>
      this.call(actor, "SELECT portability_operator_overview($1,$2) AS value", [
        actor.membershipId,
        actor.userId,
      ]),
    );
  }

  retry(actor: Member, id: string): Promise<unknown> {
    return this.owned(() =>
      this.call(actor, "SELECT portability_operator_retry($1,$2,$3) AS value", [
        id,
        actor.membershipId,
        actor.userId,
      ]),
    );
  }

  private async call(
    actor: Member,
    sql: string,
    values: string[],
  ): Promise<unknown> {
    try {
      return await withTenant(this.tenants, actor.workspaceId, async (tx) => {
        const result = await tx.query(sql, values);
        return result.rows[0]?.value;
      });
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "42501") throw new DomainError(403, "FORBIDDEN");
      if (code === "P0049")
        throw new DomainError(409, "PORTABILITY_NOT_RETRYABLE");
      throw new DomainError(503, "PORTABILITY_UNAVAILABLE");
    }
  }

  owned<T>(run: () => Promise<T>): Promise<T> {
    if (this.stopping)
      return Promise.reject(new DomainError(503, "PORTABILITY_STOPPING"));
    const task = Promise.resolve().then(run);
    this.pending.add(task);
    task.then(
      () => this.pending.delete(task),
      () => this.pending.delete(task),
    );
    return task;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.pending]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new DomainError(503, "PORTABILITY_STOP_PENDING")),
            5000,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
