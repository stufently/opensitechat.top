import { Pool } from "pg";
import { loadConfig } from "../../../packages/contracts/src/config.js";
import { schemaReady } from "../../../packages/db/src/migrate.js";
import { OutboxDispatcher } from "../../../packages/adapters/src/queue/outbox.js";
import { createStorage } from "../../api/src/storage.js";
import { startAttachmentWorker } from "./handlers/attachments.js";
import { startNotificationWorker } from "./handlers/notifications.js";
import { createNotificationPort } from "../../../packages/adapters/src/notifications.js";
const config = loadConfig();
const pool = new Pool({ connectionString: config.jobUrl });
if (!(await schemaReady(pool))) throw new Error("Worker schema is not ready");
const tenant = new Pool({ connectionString: config.tenantUrl, max: 10 });
const attachments = startAttachmentWorker(tenant, pool, createStorage(config));
const notifications = startNotificationWorker(
  tenant,
  pool,
  createNotificationPort(config),
  config,
);
const dispatcher = new OutboxDispatcher(tenant, pool, config.jobUrl);
await dispatcher.start();
await dispatcher.consume((tx, event) =>
  notifications.service.schedule(tx, event),
);
let busy = false;
const timer = setInterval(async () => {
  if (busy) return;
  busy = true;
  try {
    await dispatcher.dispatchBatch(100);
  } catch {
    console.error("Outbox dispatch failed");
  } finally {
    busy = false;
  }
}, 250);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, async () => {
    clearInterval(timer);
    await dispatcher.stop();
    await Promise.all([attachments.stop(), notifications.stop()]);
    await Promise.all([pool.end(), tenant.end()]);
    process.exit(0);
  });
