import { Client, Pool } from "pg";
import type { AppConfig } from "../../packages/contracts/src/config.js";
import { OutboxDispatcher } from "../../packages/adapters/src/queue/outbox.js";
type Input = {
  config: AppConfig;
  mode: "claim" | "enqueue" | "consumer" | "effect";
};
process.once("message", async (input: Input) => {
  const tenant = new Pool({ connectionString: input.config.tenantUrl }),
    jobs = new Pool({ connectionString: input.config.jobUrl });
  const dispatcher = new OutboxDispatcher(tenant, jobs, input.config.jobUrl);
  await dispatcher.start();
  if (input.mode === "consumer") {
    await dispatcher.consume(async () => {
      process.send?.({ paused: "consumer" });
      await new Promise(() => {});
    });
    return;
  }
  const original = Client.prototype.query;
  let paused = false;
  // Test-only interception waits after the real SQL finishes, before caller continuation.
  // It never receives a transaction URL/secret through argv, logs, or IPC responses.
  Client.prototype.query = function (this: Client, ...args: any[]) {
    const sql = typeof args[0] === "string" ? args[0] : args[0]?.text;
    const matches =
      !paused &&
      typeof sql === "string" &&
      (input.mode === "claim"
        ? sql.includes("WITH picked AS")
        : input.mode === "effect"
          ? sql === "COMMIT" &&
            (this as Client & { user: string }).user === "osc_tenant"
          : /INSERT INTO.*pgboss/is.test(sql));
    const hold = (result: unknown) => {
      if (!matches) return Promise.resolve(result);
      paused = true;
      process.send?.({ paused: input.mode });
      return new Promise(() => {});
    };
    if (typeof args.at(-1) === "function") {
      const callback = args.at(-1);
      args[args.length - 1] = (error: Error | undefined, result: unknown) => {
        if (error || !matches) callback(error, result);
        else void hold(result);
      };
      return original.apply(this, args as any);
    }
    const value = original.apply(this, args as any) as any;
    return matches ? value.then(hold) : value;
  } as any;
  if (input.mode === "effect") {
    let firstEffect = true;
    await dispatcher.consume(async (tx, event) => {
      // With two one-job slots, hold the other callback before its effect so
      // the committed-effect pause remains deterministic rather than a race.
      if (!firstEffect) await new Promise(() => {});
      firstEffect = false;
      await tx.query(
        "INSERT INTO test_crash_effects(workspace_id,event_id)VALUES($1,$2)",
        [event.workspace_id, event.id],
      );
    });
    return;
  }
  await dispatcher.dispatchBatch(100);
  process.send?.({ unexpected: "dispatch_completed_without_pause" });
});
