import { Readable } from "node:stream";
import { Type } from "@sinclair/typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { fromNodeHeaders } from "better-auth/node";
import {
  DomainError,
  object,
  requireRole,
  UUID,
  type Member,
} from "../../../../packages/contracts/src/common.js";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import type { StoragePort } from "../../../../packages/domain/src/ports/storage.js";
import { UploadClosedError } from "../../../../packages/domain/src/portability/upload-service.js";
import type { PortabilityRuntime } from "../portability-runtime.js";
import type { PortabilityDownloads } from "../portability-downloads.js";
import { accountSecurity } from "../plugins/account-security.js";
import type { AuthInstance } from "../plugins/auth.js";

const JSON_BODY_LIMIT = 64 * 1024;
const sha256 = Type.String({
  minLength: 64,
  maxLength: 64,
  pattern: "^[0-9a-f]{64}$",
});
const idempotencyHeaders = Type.Object(
  { "idempotency-key": UUID },
  { additionalProperties: true },
);

type Access = "mutate" | "status" | "cancel" | "overview" | "retry";
type WiredRuntime = PortabilityRuntime & { downloads: PortabilityDownloads };

const LIMITS = new Set(["LIMIT_EXCEEDED"]);
const ABORTED = new Set(["UPLOAD_ABORTED"]);
const INVALID = new Set([
  "EMPTY_ARCHIVE",
  "UPLOAD_NOT_STARTED",
  "USER_INVALID",
  "ADMISSION_MISMATCH",
  "WORKSPACE_INVALID",
  "MEMBERSHIP_INVALID",
  "SPOOL_KEY_REJECTED",
  "BODY_LOCKED",
]);
const UNAVAILABLE = new Set([
  "UPLOAD_STOPPING",
  "STOP_TIMEOUT",
  "STORAGE_FAILED",
  "STORE_FAILED",
  "HEARTBEAT_FAILED",
  "LEASE_LOST",
  "CLOCK_INVALID",
  "PUBLISH_REFUSED",
  "UPLOAD_REFUSED",
  "MAXIMUM_BYTES_INVALID",
  "CHUNK_INVALID",
  "HEARTBEAT_INVALID",
  "STOP_TIMEOUT_INVALID",
  "RECEIPT_RETRY_INVALID",
]);

export async function registerPortability(
  app: FastifyInstance,
  config: AppConfig,
  auth: AuthInstance,
  authPool: Pool,
  runtime: PortabilityRuntime | undefined,
  _storage: StoragePort,
) {
  const workspaceParams = object({ workspace_id: UUID });
  const jobParams = object({ workspace_id: UUID, id: UUID });
  const wired = runtime as WiredRuntime | undefined;

  function assertOrigin(req: FastifyRequest) {
    const origin = req.headers.origin;
    if (
      typeof origin !== "string" ||
      origin !== new URL(config.publicUrl).origin
    )
      throw new DomainError(403, "INVALID_ORIGIN");
  }

  function assertRuntime(): WiredRuntime {
    if (!wired?.service || !wired.uploads || !wired.downloads)
      throw new DomainError(503, "PORTABILITY_UNAVAILABLE");
    return wired;
  }

  function noStore(_req: FastifyRequest, reply: FastifyReply) {
    reply.header("cache-control", "no-store");
    reply.header("vary", "Cookie");
  }

  async function member(req: FastifyRequest, access: Access): Promise<Member> {
    const workspaceId = (req.params as { workspace_id: string }).workspace_id;
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
      query: { disableCookieCache: true, disableRefresh: true },
    });
    if (!session) throw new DomainError(401, "AUTH_REQUIRED");
    const row = (
      await authPool.query(
        "SELECT * FROM auth_workspace_memberships WHERE workspace_id=$1 AND user_id=$2 AND state='active'",
        [workspaceId, session.user.id],
      )
    ).rows[0] as
      | {
          id: string;
          role: Member["role"];
          mode: string;
          lifecycle: string;
        }
      | undefined;
    if (!row) throw new DomainError(403, "FORBIDDEN");
    const actor: Member = {
      kind: "member",
      userId: session.user.id,
      membershipId: row.id,
      workspaceId,
      role: row.role,
    };
    requireRole(actor, "admin");
    const importing = row.lifecycle === "importing";
    const allowed =
      row.lifecycle === "active" ||
      (importing &&
        ["status", "cancel", "overview", "retry"].includes(access)) ||
      (row.lifecycle === "transferred" &&
        row.role === "owner" &&
        access === "overview");
    if (!allowed) throw new DomainError(403, "FORBIDDEN");
    if (row.mode === "saas" && (row.role === "owner" || row.role === "admin")) {
      const security = await accountSecurity(
        authPool,
        session.session.id,
        session.user.id,
      );
      if (!security.session_verified)
        throw new DomainError(403, "TOTP_REQUIRED");
    }
    return actor;
  }

  function idempotencyKey(req: FastifyRequest) {
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string") throw new DomainError(400, "VALIDATION_ERROR");
    return key;
  }

  await app.register(async (scope) => {
    scope.addHook("onRequest", async (req, reply) => {
      noStore(req, reply);
      if (req.headers.authorization !== undefined)
        throw new DomainError(401, "AUTH_REQUIRED");
    });
    scope.addHook("onSend", async (req, reply) => {
      noStore(req, reply);
    });
    scope.addContentTypeParser(
      "application/zip",
      { bodyLimit: Number.MAX_SAFE_INTEGER },
      (_request, payload, done) => {
        done(null, payload);
      },
    );

    scope.get("/api/v1/account/portability-workspaces", async (req) => {
      const session = await auth.api.getSession({
        headers: fromNodeHeaders(req.headers),
        query: { disableCookieCache: true, disableRefresh: true },
      });
      if (!session) throw new DomainError(401, "AUTH_REQUIRED");
      const rows = await authPool.query(
        `SELECT workspace_id AS id, workspace_name AS name, role, lifecycle, mode
         FROM auth_workspace_memberships WHERE user_id=$1 AND state='active'
         AND role IN ('owner','admin') AND (lifecycle IN ('active','importing') OR (lifecycle='transferred' AND role='owner'))
         ORDER BY workspace_name,workspace_id LIMIT 100`,
        [session.user.id],
      );
      // Only workspace navigation metadata; project data still requires current scoped auth.
      return { workspaces: rows.rows };
    });

    scope.get<{ Params: { workspace_id: string } }>(
      "/api/v1/workspaces/:workspace_id/portability/overview",
      { schema: { params: workspaceParams } },
      async (req) =>
        assertRuntime().operators.overview(await member(req, "overview")),
    );
    scope.post<{ Params: { workspace_id: string; id: string } }>(
      "/api/v1/workspaces/:workspace_id/portability/jobs/:id/retry",
      { schema: { params: jobParams }, bodyLimit: JSON_BODY_LIMIT },
      async (req) => {
        const actor = await member(req, "retry");
        assertOrigin(req);
        return assertRuntime().operators.retry(actor, req.params.id);
      },
    );

    scope.post<{
      Params: { workspace_id: string };
      Body: { siteIds?: string[] };
    }>(
      "/api/v1/workspaces/:workspace_id/portability/exports",
      {
        bodyLimit: JSON_BODY_LIMIT,
        schema: {
          params: workspaceParams,
          headers: idempotencyHeaders,
          body: object({ siteIds: Type.Optional(Type.Array(UUID)) }),
        },
      },
      async (req, reply) => {
        const actor = await member(req, "mutate");
        assertOrigin(req);
        const current = assertRuntime();
        const job = await current.service.requestExport(
          actor,
          req.body ?? {},
          idempotencyKey(req),
        );
        return reply.code(202).send(job);
      },
    );

    scope.post<{
      Params: { workspace_id: string };
      Body: { archiveRef: string; sha256: string };
    }>(
      "/api/v1/workspaces/:workspace_id/portability/validations",
      {
        bodyLimit: JSON_BODY_LIMIT,
        schema: {
          params: workspaceParams,
          headers: idempotencyHeaders,
          body: object({ archiveRef: UUID, sha256 }),
        },
      },
      async (req, reply) => {
        const actor = await member(req, "mutate");
        assertOrigin(req);
        const current = assertRuntime();
        const job = await current.service.requestValidation(
          actor,
          req.body,
          idempotencyKey(req),
        );
        return reply.code(202).send(job);
      },
    );

    scope.post<{
      Params: { workspace_id: string };
      Body: { validationId: string };
    }>(
      "/api/v1/workspaces/:workspace_id/portability/imports",
      {
        bodyLimit: JSON_BODY_LIMIT,
        schema: {
          params: workspaceParams,
          headers: idempotencyHeaders,
          body: object({ validationId: UUID }),
        },
      },
      async (req, reply) => {
        const actor = await member(req, "mutate");
        assertOrigin(req);
        const current = assertRuntime();
        const job = await current.service.requestImport(
          actor,
          req.body,
          idempotencyKey(req),
        );
        return reply.code(202).send(job);
      },
    );

    scope.post<{
      Params: { workspace_id: string };
      Body: { importJobId: string };
    }>(
      "/api/v1/workspaces/:workspace_id/portability/replays",
      {
        bodyLimit: JSON_BODY_LIMIT,
        schema: {
          params: workspaceParams,
          headers: idempotencyHeaders,
          body: object({ importJobId: UUID }),
        },
      },
      async (req, reply) => {
        const actor = await member(req, "mutate");
        assertOrigin(req);
        const current = assertRuntime();
        const job = await current.service.requestReplay(
          actor,
          req.body,
          idempotencyKey(req),
        );
        return reply.code(202).send(job);
      },
    );

    scope.get<{ Params: { workspace_id: string; id: string } }>(
      "/api/v1/workspaces/:workspace_id/portability/jobs/:id",
      { schema: { params: jobParams } },
      async (req) => {
        const actor = await member(req, "status");
        const current = assertRuntime();
        return current.service.job(actor, req.params.id);
      },
    );

    scope.post<{ Params: { workspace_id: string; id: string } }>(
      "/api/v1/workspaces/:workspace_id/portability/jobs/:id/cancel",
      { bodyLimit: JSON_BODY_LIMIT, schema: { params: jobParams } },
      async (req) => {
        const actor = await member(req, "cancel");
        assertOrigin(req);
        const current = assertRuntime();
        return current.service.cancel(actor, req.params.id);
      },
    );

    scope.post<{ Params: { workspace_id: string } }>(
      "/api/v1/workspaces/:workspace_id/portability/uploads",
      {
        bodyLimit: Number.MAX_SAFE_INTEGER,
        schema: { params: workspaceParams },
      },
      async (req, reply) => {
        const payload = req.body as unknown;
        let handed = false;
        const controller = new AbortController();
        const abort = () => controller.abort();
        const onAborted = () => abort();
        const onClose = () => {
          if (!reply.raw.writableFinished) abort();
        };
        req.raw.on("aborted", onAborted);
        reply.raw.on("close", onClose);
        try {
          const actor = await member(req, "mutate");
          assertOrigin(req);
          const current = assertRuntime();
          if (!(payload instanceof Readable))
            throw new DomainError(400, "UPLOAD_INVALID");
          handed = true;
          const receipt = await current.uploads.accept(
            {
              body: Readable.toWeb(payload) as ReadableStream<Uint8Array>,
              signal: controller.signal,
            },
            {
              workspaceId: actor.workspaceId,
              membershipId: actor.membershipId,
              userId: actor.userId,
            },
          );
          return reply.code(201).send(receipt);
        } catch (error) {
          throw classifyUpload(error);
        } finally {
          req.raw.removeListener("aborted", onAborted);
          reply.raw.removeListener("close", onClose);
          if (!handed && payload instanceof Readable) payload.destroy();
        }
      },
    );

    scope.get<{ Params: { workspace_id: string; id: string } }>(
      "/api/v1/workspaces/:workspace_id/portability/jobs/:id/download",
      { schema: { params: jobParams } },
      async (req, reply) => {
        const actor = await member(req, "mutate");
        const current = assertRuntime();
        const controller = new AbortController();
        const abort = () => controller.abort();
        const onAborted = () => abort();
        const onClose = () => {
          if (!reply.raw.writableFinished) abort();
        };
        const detach = () => {
          req.raw.removeListener("aborted", onAborted);
          reply.raw.removeListener("close", onClose);
        };
        req.raw.on("aborted", onAborted);
        reply.raw.on("close", onClose);
        try {
          const opened = await current.downloads.open(
            actor,
            req.params.id,
            controller.signal,
            async () => {
              await member(req, "mutate");
            },
          );
          opened.stream.on("close", detach);
          reply.header("content-type", "application/zip");
          reply.header(
            "content-disposition",
            'attachment; filename="opensitechat-export.zip"',
          );
          reply.header("content-length", opened.proof.bytes.toString(10));
          return reply.send(opened.stream);
        } catch (error) {
          detach();
          throw error;
        }
      },
    );
  });
}

function classifyUpload(error: unknown): Error {
  if (error instanceof DomainError) return error;
  if (!(error instanceof UploadClosedError))
    return new DomainError(503, "PORTABILITY_UNAVAILABLE");
  if (LIMITS.has(error.code)) return new DomainError(413, "UPLOAD_LIMIT");
  if (ABORTED.has(error.code)) return new DomainError(400, "UPLOAD_ABORTED");
  if (INVALID.has(error.code)) return new DomainError(400, "UPLOAD_INVALID");
  if (UNAVAILABLE.has(error.code))
    return new DomainError(503, "PORTABILITY_UNAVAILABLE");
  return new DomainError(503, "PORTABILITY_UNAVAILABLE");
}
