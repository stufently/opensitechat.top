import { registerOnboarding } from "./routes/onboarding.js";
import type { DomainProofPort } from "../../../packages/domain/src/ports/domain-proof.js";
import { validateTrustedProxyCidrs } from "./plugins/rate-limit.js";
import { configurePortabilityTemporaryBudget } from "../../../packages/adapters/src/portability/temporary-budget.js";
import { registerPortability } from "./routes/portability.js";
import { registerPortabilityTransfer } from "./routes/portability-transfer.js";
import type { SafeTransferHttps } from "../../../packages/adapters/src/portability/transfer/safe-https.js";
import Fastify from "fastify";
import swagger from "@fastify/swagger";
import { registerIntegrations } from "./routes/integrations.js";
import { createWebhookPort } from "../../../packages/adapters/src/integrations/webhooks.js";
import type { WebhookPort } from "../../../packages/domain/src/ports/webhooks.js";
import {
  registerTokenBoundaries,
  hasScopedAPIToken,
} from "./plugins/api-tokens.js";
import { createCLIProviders } from "../../../packages/adapters/src/ai/profiles.js";
import { createSMTPVisitorMail } from "../../../packages/adapters/src/mail/smtp.js";
import { createNotificationPort } from "../../../packages/adapters/src/notifications.js";
import { registerNotifications } from "./routes/notifications.js";
import { AIService } from "../../../packages/domain/src/ai/service.js";
import type { ConversationsService } from "../../../packages/domain/src/conversations/service.js";
import type { StoragePort } from "../../../packages/domain/src/ports/storage.js";
import type { AttachmentService } from "../../../packages/domain/src/conversations/attachments.js";
import { createStorage } from "./storage.js";
import { registerAttachments } from "./routes/attachments.js";
import { registerInboxTools } from "./routes/inbox.js";
import type { AIProvider } from "../../../packages/domain/src/ports/ai-provider.js";
import { registerAI } from "./routes/ai.js";
import { registerKnowledge } from "./routes/knowledge.js";
import { registerReporting } from "./routes/reporting.js";
import { registerVisitorIdentity } from "./routes/visitor-identity.js";
import type { VisitorMailAdapter } from "../../../packages/domain/src/identity/email-links.js";
import cors from "@fastify/cors";
import {
  createPrivacyRuntime,
  type PrivacyRuntime,
} from "./privacy-runtime.js";
import {
  createTransferRuntime,
  unfinishedStop,
  closeDrainedPools,
  type TransferRuntime,
} from "./transfer-runtime.js";
import {
  createPortabilityRuntime,
  type PortabilityRuntime,
} from "./portability-runtime.js";
import { ProjectTransferReadAuthority } from "../../../packages/adapters/src/portability/transfer/read-authority.js";
import { registerTransferReadAuthority } from "./routes/transfer-authority.js";
import { registerPrivacy } from "./routes/privacy.js";
import { serializeRequest } from "./plugins/logging.js";
import { Pool } from "pg";
import { registerAdministration } from "./routes/administration.js";
import { registerGovernance } from "./routes/governance.js";
import { registerAuth, createAuth } from "./plugins/auth.js";
import { registerConversations } from "./routes/conversations.js";
import { registerRealtime } from "./plugins/realtime.js";
import { registerFrontend } from "./plugins/frontend.js";
import { DomainError } from "../../../packages/contracts/src/common.js";
import type { AppConfig } from "../../../packages/contracts/src/config.js";
import { schemaReady } from "../../../packages/db/src/migrate.js";
import {
  readOperationsState,
  operationsBlocked,
} from "../../../packages/contracts/src/operations.js";
export async function buildApp(
  config: AppConfig,
  providers: Map<string, AIProvider> = createCLIProviders(config),
  mailAdapter: VisitorMailAdapter | undefined = createSMTPVisitorMail(config),
  options: {
    domainProof?: DomainProofPort;
    webhookPort?: WebhookPort;
    realtimeChat?: ConversationsService;
    storage?: StoragePort;
    attachmentService?: AttachmentService;
    transferHttps?: SafeTransferHttps;
  } = {},
) {
  validateTrustedProxyCidrs(config.trustedProxyCidrs ?? []);
  const app = Fastify({
    logger: config.log
      ? {
          level: "info",
          serializers: { req: serializeRequest },
          redact: [
            "req.headers.authorization",
            "req.headers.cookie",
            'res.headers["set-cookie"]',
            "body",
          ],
        }
      : false,
    bodyLimit: 65536,
    trustProxy: false,
    ajv: { customOptions: { removeAdditional: false } },
  });
  registerTokenBoundaries(app);
  await app.register(swagger, {
    openapi: {
      info: { title: "OpenSiteChat API", version: "1.0.0" },
      components: {
        securitySchemes: {
          apiToken: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "osc_api_...",
          },
          cookieAuth: {
            type: "apiKey",
            in: "cookie",
            name: "better-auth.session_token",
          },
        },
      },
    },
  });

  const pool = new Pool({ connectionString: config.tenantUrl, max: 10 });
  const authPool = new Pool({ connectionString: config.authUrl, max: 5 });
  const jobs = new Pool({ connectionString: config.jobUrl, max: 2 });
  let closeOwnsPools = false;
  let runtime: PrivacyRuntime | undefined;
  let transfer: TransferRuntime | undefined;
  let portability: PortabilityRuntime | undefined;
  let aiTimer: ReturnType<typeof setInterval> | undefined;
  let watchdogTimer: ReturnType<typeof setInterval> | undefined;
  let watchdogPending: Promise<void> | undefined;
  app.addHook("onRequest", async (request) => {
    const path = new URL(request.url, "http://localhost").pathname;
    if (
      path === "/health/live" ||
      path === "/health/ready" ||
      !path.startsWith("/api/")
    )
      return;
    try {
      const state = await readOperationsState(config.operationsStatePath);
      if (
        operationsBlocked(state) &&
        !(
          state?.kind === "install" &&
          state.stage === "awaiting_setup" &&
          path === "/api/v1/setup"
        )
      )
        throw new Error();
    } catch {
      throw new DomainError(503, "MAINTENANCE");
    }
  });
  app.setErrorHandler((error, request, reply) => {
    const e = error as Error & { validation?: unknown };
    const status =
      error instanceof DomainError ? error.status : e.validation ? 400 : 500;
    if (
      error instanceof DomainError &&
      status === 429 &&
      error.details &&
      typeof error.details.retry_after_seconds === "number"
    )
      reply.header("retry-after", String(error.details.retry_after_seconds));
    reply.code(status).send({
      error: {
        code:
          error instanceof DomainError
            ? error.code
            : e.validation
              ? "VALIDATION_ERROR"
              : "INTERNAL_ERROR",
        message: status === 500 ? "Internal error" : e.message,
        request_id: request.id,
        ...(error instanceof DomainError && error.details
          ? { details: error.details }
          : {}),
      },
    });
  });
  try {
    const storage = options.storage ?? createStorage(config);
    const blocked = async () => {
      try {
        return operationsBlocked(
          await readOperationsState(config.operationsStatePath),
        );
      } catch {
        return true;
      }
    };
    await configurePortabilityTemporaryBudget(config, jobs);
    runtime = await createPrivacyRuntime(config, pool, jobs, storage, blocked);
    transfer = await createTransferRuntime(config, pool, jobs);
    portability = createPortabilityRuntime(
      config,
      pool,
      jobs,
      authPool,
      storage,
      runtime,
      transfer,
      { transferHttps: options.transferHttps },
    );
    if (
      transfer.gates &&
      transfer.journal &&
      config.privacyJournal &&
      config.transferJournal
    ) {
      await registerTransferReadAuthority(
        app,
        new ProjectTransferReadAuthority(
          jobs,
          authPool,
          transfer.gates,
          transfer.journal,
          {
            originId: config.privacyJournal.originId,
            ledgerId: config.privacyJournal.ledgerId,
            requiredFrom: config.privacyJournal.requiredFrom,
            gateLedgerId: config.transferJournal.ledgerId,
            gateRequiredFrom: config.transferJournal.requiredFrom,
            hashingKey: config.hashingKey,
          },
        ),
      );
    }
    const auth = createAuth(authPool, config);
    await registerRealtime(
      app,
      config,
      auth,
      authPool,
      pool,
      options.realtimeChat,
    );
    await registerAuth(app, config, authPool, auth);
    await registerIntegrations(
      app,
      config,
      auth,
      authPool,
      pool,
      options.webhookPort ?? createWebhookPort(),
    );
    app.get("/api/v1/openapi", async () => app.swagger());
    await app.register(cors, {
      origin: async (origin: string | undefined) => {
        if (!origin) return false;
        if (
          [
            new URL(config.publicUrl).origin,
            new URL(config.widgetUrl).origin,
          ].includes(origin)
        )
          return true;
        return Boolean(
          (
            await authPool.query(
              "SELECT 1 FROM auth_site_lookup WHERE origin=$1 AND state='active'LIMIT 1",
              [origin],
            )
          ).rows.length,
        );
      },
      credentials: true,
      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "Idempotency-Key",
        "X-Setup-Token",
      ],
    });
    app.addHook("onRequest", async (req) => {
      if (
        !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
        req.url.startsWith("/api/v1/workspaces/") &&
        !hasScopedAPIToken(req) &&
        req.headers.origin !== new URL(config.publicUrl).origin
      )
        throw new DomainError(403, "INVALID_ORIGIN");
    });
    await registerPrivacy(
      app,
      config,
      auth,
      authPool,
      runtime.privacy,
      runtime.retention,
      { available: () => runtime!.available() },
    );
    await registerPortability(
      app,
      config,
      auth,
      authPool,
      portability,
      storage,
    );
    await registerPortabilityTransfer(
      app,
      config,
      auth,
      authPool,
      portability?.transfers,
    );
    registerOnboarding(app, config, auth, authPool, pool, options.domainProof);
    await registerAdministration(app, auth, authPool, pool, config);
    await registerGovernance(app, config, auth, authPool, pool);
    const attachments = await registerAttachments(
      app,
      config,
      auth,
      authPool,
      pool,
      storage,
      options.attachmentService,
      runtime.writerOptions,
    );
    await registerInboxTools(app, auth, authPool, pool, config.hashingKey);
    await registerNotifications(
      app,
      config,
      auth,
      authPool,
      pool,
      createNotificationPort(config),
    );
    await registerConversations(
      app,
      config,
      auth,
      authPool,
      pool,
      Boolean(mailAdapter),
    );
    await registerVisitorIdentity(
      app,
      config,
      auth,
      authPool,
      pool,
      mailAdapter,
    );
    const ai = new AIService(pool, providers, config.mode);
    await registerAI(app, auth, authPool, pool, ai, config.masterKey);
    await registerKnowledge(app, auth, authPool, pool, config);
    await registerReporting(app, config, auth, authPool, pool);
    let ticking = false;
    aiTimer = setInterval(async () => {
      if (ticking) return;
      ticking = true;
      try {
        if (
          operationsBlocked(
            await readOperationsState(config.operationsStatePath),
          )
        )
          return;
        await ai.tick(jobs);
      } catch {
        app.log.error("AI scheduler failed");
      } finally {
        ticking = false;
      }
    }, 500);
    let stoppingAI = false;
    watchdogTimer = setInterval(() => {
      if (stoppingAI || watchdogPending) return;
      watchdogPending = (async () => {
        try {
          if (
            operationsBlocked(
              await readOperationsState(config.operationsStatePath),
            )
          )
            return;
          await ai.watchdog(jobs);
        } catch {
          app.log.error("AI watchdog failed");
        }
      })().finally(() => {
        watchdogPending = undefined;
      });
    }, 1000);
    await registerFrontend(app, config, authPool);
    app.get("/health/live", async () => ({ ok: true }));
    const runtimeReady = async () =>
      (await schemaReady(pool)) &&
      Boolean(
        (await authPool.query("SELECT owner_id FROM installation WHERE id=1"))
          .rows[0]?.owner_id,
      );
    // Verify the API's actual runtime pools while maintenance keeps traffic closed.
    app.get("/health/runtime", async (_req, reply) => {
      try {
        if (await runtimeReady()) return { ok: true };
      } catch {}
      return reply.code(503).send({ ok: false });
    });
    app.get("/health/ready", async (_req, reply) => {
      try {
        if (
          operationsBlocked(
            await readOperationsState(config.operationsStatePath),
          ) ||
          !(await runtimeReady()) ||
          !(await runtime!.ready()) ||
          !(await transfer!.ready())
        )
          return reply.code(503).send({ ok: false });
      } catch {
        return reply.code(503).send({ ok: false });
      }
      return { ok: true };
    });
    app.addHook("onClose", async () => {
      stoppingAI = true;
      clearInterval(aiTimer);
      clearInterval(watchdogTimer);
      await watchdogPending;
      const failures: unknown[] = [];
      for (const step of [
        () => ai.stop(),
        () => attachments.stop(),
        () => portability?.stop() ?? Promise.resolve(),
        () => transfer!.stop(),
        () => runtime!.stop(),
      ]) {
        try {
          await step();
        } catch (stopError) {
          failures.push(stopError);
        }
      }
      if (closeOwnsPools)
        await closeDrainedPools([pool, authPool, jobs], failures);
      if (failures.length > 0) throw failures[0];
    });
    closeOwnsPools = true;
    return app;
  } catch (error) {
    if (!closeOwnsPools) {
      if (aiTimer) clearInterval(aiTimer);
      if (watchdogTimer) clearInterval(watchdogTimer);
      await watchdogPending;
      let drainFailed = false;
      for (const step of [
        () => portability?.stop(),
        () => transfer?.stop(),
        () => runtime?.stop(),
      ]) {
        try {
          await step();
        } catch (stopError) {
          drainFailed ||= unfinishedStop(stopError);
        }
      }
      try {
        await app.close();
      } catch (stopError) {
        drainFailed ||= unfinishedStop(stopError);
      }
      if (!drainFailed) {
        await Promise.allSettled([pool.end(), authPool.end(), jobs.end()]);
      }
    }
    throw error;
  }
}
