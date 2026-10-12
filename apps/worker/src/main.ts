import { Pool } from "pg";
import { createWebhookPort } from "../../../packages/adapters/src/integrations/webhooks.js";
import { WebhooksService } from "../../../packages/domain/src/integrations/webhooks.js";
import { startWebhookWorker } from "./handlers/webhooks.js";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "../../../packages/contracts/src/config.js";
import { schemaReady } from "../../../packages/db/src/migrate.js";
import { OutboxDispatcher } from "../../../packages/adapters/src/queue/outbox.js";
import { NotificationService } from "../../../packages/domain/src/notifications/service.js";
import { createStorage } from "../../api/src/storage.js";
import { startAttachmentWorker } from "./handlers/attachments.js";
import { startNotificationWorker } from "./handlers/notifications.js";
import { createNotificationPort } from "../../../packages/adapters/src/notifications.js";
import { startKnowledgeImportWorker } from "./handlers/knowledge.js";
import { ImportsService } from "../../../packages/domain/src/knowledge/imports.js";
import { createKnowledgeFetchPort } from "../../../packages/adapters/src/network/safe-https.js";
import { startServiceCycleWorker } from "./handlers/service-cycles.js";
import { AssignmentService } from "../../../packages/domain/src/conversations/assignment.js";
import { SLAService } from "../../../packages/domain/src/reporting/sla.js";
import {
  readOperationsState,
  operationsBlocked,
} from "../../../packages/contracts/src/operations.js";

const config = loadConfig();
const controller = new AbortController();
let stopping = false;
let pool: Pool | undefined, tenant: Pool | undefined;
let dispatcher: OutboxDispatcher | undefined;
let attachments: ReturnType<typeof startAttachmentWorker> | undefined;
let notifications: ReturnType<typeof startNotificationWorker> | undefined;
let knowledge: ReturnType<typeof startKnowledgeImportWorker> | undefined;
let assignment: ReturnType<typeof startServiceCycleWorker> | undefined;
let sla: ReturnType<typeof startServiceCycleWorker> | undefined;
let serviceTenant: Pool | undefined;
let webhookTenant: Pool | undefined;
let webhooks: ReturnType<typeof startWebhookWorker> | undefined;
let service: NotificationService | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
let cleanupPromise: Promise<void> | undefined;
let startup: Promise<void> = Promise.resolve();
async function cleanup() {
  cleanupPromise ??= (async () => {
    if (timer) clearInterval(timer);
    await dispatcher?.stop();
    await Promise.all([
      attachments?.stop(),
      notifications ? notifications.stop() : service?.stop(),
      knowledge?.stop(),
      assignment?.stop(),
      sla?.stop(),
      webhooks?.stop(),
    ]);
    await Promise.all([
      pool?.end(),
      tenant?.end(),
      serviceTenant?.end(),
      webhookTenant?.end(),
    ]);
  })();
  return cleanupPromise;
}
async function stop() {
  if (stopping) return;
  stopping = true;
  controller.abort();
  await startup.catch(() => {});
  await cleanup();
  process.exit(0);
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void stop().catch(() => {
      console.error("Worker shutdown failed");
      process.exit(1);
    });
  });

async function start() {
  let reported = false;
  while (!stopping) {
    try {
      if (
        !operationsBlocked(
          await readOperationsState(config.operationsStatePath),
        )
      )
        break;
    } catch {
      /* Invalid configured state survives restarts and stays closed. */
    }
    if (!reported) {
      console.info("Worker paused for maintenance");
      reported = true;
    }
    await delay(500, undefined, { signal: controller.signal }).catch(() => {});
  }
  if (stopping) return;
  pool = new Pool({
    connectionString: config.jobUrl,
    connectionTimeoutMillis: 5000,
    query_timeout: 5000,
  });
  const compatible = await schemaReady(pool);
  if (stopping) return;
  if (!compatible) throw new Error("Worker schema is not ready");
  tenant = new Pool({
    connectionString: config.tenantUrl,
    max: 10,
    connectionTimeoutMillis: 5000,
  });
  const port = createNotificationPort(config);
  service = new NotificationService(tenant, port, config);
  dispatcher = new OutboxDispatcher(tenant, pool, config.jobUrl);
  await dispatcher.start();
  if (stopping) return;
  await dispatcher.consume((tx, event) => service!.schedule(tx, event));
  if (stopping) return;
  attachments = startAttachmentWorker(tenant, pool, createStorage(config));
  notifications = startNotificationWorker(tenant, pool, port, config, service);
  knowledge = startKnowledgeImportWorker(
    pool,
    new ImportsService(tenant, createKnowledgeFetchPort()),
  );
  serviceTenant = new Pool({
    connectionString: config.tenantUrl,
    max: 4,
    connectionTimeoutMillis: 5000,
  });
  const serviceBlocked = async () => {
    try {
      return (
        stopping ||
        operationsBlocked(await readOperationsState(config.operationsStatePath))
      );
    } catch {
      return true;
    }
  };
  webhookTenant = new Pool({
    connectionString: config.tenantUrl,
    max: 3,
    connectionTimeoutMillis: 5000,
  });
  webhooks = startWebhookWorker(
    pool,
    new WebhooksService(webhookTenant, createWebhookPort(), config),
    serviceBlocked,
  );
  assignment = startServiceCycleWorker(
    pool,
    new AssignmentService(serviceTenant),
    serviceBlocked,
    5000,
    "assignment",
  );
  sla = startServiceCycleWorker(
    pool,
    new SLAService(serviceTenant),
    serviceBlocked,
    15000,
    "sla",
  );
  let busy = false;
  timer = setInterval(async () => {
    if (busy || stopping) return;
    busy = true;
    try {
      let blocked = false;
      try {
        blocked = operationsBlocked(
          await readOperationsState(config.operationsStatePath),
        );
      } catch {
        blocked = true;
      }
      if (blocked) {
        void stop();
        return;
      }
      await dispatcher!.dispatchBatch(100);
    } catch {
      console.error("Outbox dispatch failed");
    } finally {
      busy = false;
    }
  }, 250);
}
startup = start();
try {
  await startup;
} catch {
  if (!stopping) {
    console.error("Worker startup failed");
    await cleanup();
    process.exitCode = 1;
  }
}
