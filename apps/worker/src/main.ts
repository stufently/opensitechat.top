import { startAbuseMaintenanceWorker } from "./handlers/abuse.js";
import { configurePortabilityTemporaryBudget } from "../../../packages/adapters/src/portability/temporary-budget.js";
import { Pool } from "pg";
import { createWebhookPort } from "../../../packages/adapters/src/integrations/webhooks.js";
import { WebhooksService } from "../../../packages/domain/src/integrations/webhooks.js";
import { startWebhookWorker } from "./handlers/webhooks.js";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "../../../packages/contracts/src/config.js";
import { schemaReady } from "../../../packages/db/src/migrate.js";
import {
  createPrivacyRuntime,
  type PrivacyRuntime,
} from "../../api/src/privacy-runtime.js";
import {
  createTransferRuntime,
  closeDrainedPools,
  type TransferRuntime,
} from "../../api/src/transfer-runtime.js";
import {
  createPortabilityRuntime,
  type PortabilityRuntime,
} from "../../api/src/portability-runtime.js";
import { startPrivacyWorker } from "./handlers/privacy.js";
import { startPortabilityWorker } from "./handlers/portability.js";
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
let pool: Pool | undefined,
  tenant: Pool | undefined,
  authPool: Pool | undefined;
let dispatcher: OutboxDispatcher | undefined;
let attachments: ReturnType<typeof startAttachmentWorker> | undefined;
let notifications: ReturnType<typeof startNotificationWorker> | undefined;
let runtime: PrivacyRuntime | undefined;
let transfer: TransferRuntime | undefined;
let portabilityRuntime: PortabilityRuntime | undefined;
let portabilityWorker: ReturnType<typeof startPortabilityWorker> | undefined;
let privacy: ReturnType<typeof startPrivacyWorker> | undefined;
let knowledge: ReturnType<typeof startKnowledgeImportWorker> | undefined;
let abuse: ReturnType<typeof startAbuseMaintenanceWorker> | undefined;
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
    const failures: unknown[] = [];
    const run = async (work: Promise<unknown> | undefined) => {
      try {
        await work;
      } catch (error) {
        failures.push(error);
      }
    };
    try {
      await portabilityWorker?.stop();
    } catch (error) {
      failures.push(error);
    }
    try {
      await portabilityRuntime?.stop();
    } catch (error) {
      failures.push(error);
    }
    const privacyStop = privacy?.stop();
    const runtimeStop = runtime?.stop();
    const transferStop = transfer?.stop();
    const attachmentStop = attachments?.stop();
    const early = Promise.allSettled([
      privacyStop,
      runtimeStop,
      transferStop,
      attachmentStop,
    ]);
    for (const result of await early) {
      if (result.status === "rejected") failures.push(result.reason);
    }
    await run(dispatcher?.stop());
    const workers = await Promise.allSettled([
      notifications ? notifications.stop() : service?.stop(),
      knowledge?.stop(),
      abuse?.stop(),
      assignment?.stop(),
      sla?.stop(),
      webhooks?.stop(),
    ]);
    for (const result of workers) {
      if (result.status === "rejected") failures.push(result.reason);
    }
    await closeDrainedPools(
      [pool, tenant, authPool, serviceTenant, webhookTenant].filter(
        (item): item is Pool => item !== undefined,
      ),
      failures,
    );
    if (failures.length > 0) throw failures[0];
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
  const storage = createStorage(config);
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
  await configurePortabilityTemporaryBudget(config, pool);
  runtime = await createPrivacyRuntime(
    config,
    tenant,
    pool,
    storage,
    async () => false,
  );
  if (stopping) return;
  transfer = await createTransferRuntime(config, tenant, pool);
  if (stopping) return;
  authPool = new Pool({
    connectionString: config.authUrl,
    max: 2,
    connectionTimeoutMillis: 5000,
  });
  portabilityRuntime = createPortabilityRuntime(
    config,
    tenant,
    pool,
    authPool,
    storage,
    runtime,
    transfer,
  );
  if (portabilityRuntime)
    portabilityWorker = startPortabilityWorker(
      portabilityRuntime.service,
      serviceBlocked,
    );
  if (stopping) return;
  service = new NotificationService(tenant, port, config);
  dispatcher = new OutboxDispatcher(tenant, pool, config.jobUrl);
  await dispatcher.start();
  if (stopping) return;
  await dispatcher.consume((tx, event) => service!.schedule(tx, event));
  if (stopping) return;
  privacy = startPrivacyWorker(
    runtime.privacy,
    runtime.retention,
    pool,
    serviceBlocked,
  );
  attachments = startAttachmentWorker(
    tenant,
    pool,
    storage,
    runtime.writerOptions,
  );
  notifications = startNotificationWorker(tenant, pool, port, config, service);
  abuse = startAbuseMaintenanceWorker(pool, tenant, serviceBlocked);
  knowledge = startKnowledgeImportWorker(
    pool,
    new ImportsService(tenant, createKnowledgeFetchPort()),
  );
  serviceTenant = new Pool({
    connectionString: config.tenantUrl,
    max: 4,
    connectionTimeoutMillis: 5000,
  });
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
