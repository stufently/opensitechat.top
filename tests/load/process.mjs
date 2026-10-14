import { appendFileSync } from "node:fs";
import { Pool } from "pg";
import { config } from "./config.mjs";
import { OutboxDispatcher } from "../../packages/adapters/src/queue/outbox.ts";
const c = config(),
  role = process.argv[2],
  replica = process.argv[3];
if (role === "api") {
  const { buildApp } = await import("../../apps/api/src/app.ts");
  const fake = {
    async generate(input, { signal }) {
      appendFileSync(
        "/reports/fake-ai.ndjson",
        `${JSON.stringify({ time: Date.now(), replica, stage: "started" })}\n`,
      );
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 2000);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error("ABORTED"));
          },
          { once: true },
        );
      });
      appendFileSync(
        "/reports/fake-ai.ndjson",
        `${JSON.stringify({ time: Date.now(), replica, stage: "finished" })}\n`,
      );
      return {
        answer: "Local fake answer",
        citation_ids: input.sources.map((x) => x.id).slice(0, 1),
        handoff: !input.sources.length,
      };
    },
  };
  const app = await buildApp(c, new Map([["codex", fake]]));
  await app.listen({ host: "127.0.0.1", port: Number(replica) });
  process.send?.({ ready: true });
  process.once("SIGTERM", async () => {
    await app.close();
    process.exit(0);
  });
} else if (role === "worker") {
  const tenant = new Pool({ connectionString: c.tenantUrl, max: 10 }),
    jobs = new Pool({ connectionString: c.jobUrl, max: 2 });
  const dispatcher = new OutboxDispatcher(tenant, jobs, c.jobUrl);
  await dispatcher.start();
  await dispatcher.consume(async (_tx, event) => {
    appendFileSync(
      "/reports/queue-start.ndjson",
      `${JSON.stringify({
        time: Date.now(),
        event_id: event.id,
        lag_ms: Date.now() - new Date(event.created_at).getTime(),
        stage: "consumer_start",
      })}\n`,
    );
  });
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await dispatcher.dispatchBatch(100);
    } catch {
      appendFileSync(
        "/reports/faults.ndjson",
        `${JSON.stringify({ time: Date.now(), kind: "dispatcher_error" })}\n`,
      );
    } finally {
      busy = false;
    }
  }, 250);
  process.send?.({ ready: true });
  process.once("SIGTERM", async () => {
    clearInterval(timer);
    await dispatcher.stop();
    await Promise.all([tenant.end(), jobs.end()]);
    process.exit(0);
  });
} else throw new Error("Unknown private benchmark role");
