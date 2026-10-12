import type { Pool, PoolClient } from "pg";
export type TenantIsolation = "read committed" | "repeatable read";
export type TenantTx = PoolClient & { readonly workspaceId: string };
export async function withTenant<T>(
  pool: Pool,
  workspaceId: string,
  fn: (tx: TenantTx) => Promise<T>,
  isolation: TenantIsolation = "read committed",
): Promise<T> {
  if (!/^[0-9a-f-]{36}$/i.test(workspaceId))
    throw new Error("Invalid tenant context");
  if (isolation !== "read committed" && isolation !== "repeatable read")
    throw new Error("Invalid tenant isolation");
  const client = await pool.connect();
  try {
    await client.query(
      isolation === "repeatable read"
        ? "BEGIN ISOLATION LEVEL REPEATABLE READ"
        : "BEGIN",
    );
    await client.query(
      "SELECT set_config('app.workspace_id',$1,true),set_config('statement_timeout','5000',true),set_config('idle_in_transaction_session_timeout','10000',true)",
      [workspaceId],
    );
    const tx = Object.assign(client, { workspaceId });
    const result = await fn(tx);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}
