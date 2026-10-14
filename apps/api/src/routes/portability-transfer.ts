import { Type } from "@sinclair/typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { fromNodeHeaders } from "better-auth/node";
import {
  DomainError,
  object,
  UUID,
} from "../../../../packages/contracts/src/common.js";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import type { AuthInstance } from "../plugins/auth.js";
import type { PortabilityTransferActions } from "../portability-transfer-actions.js";

const JSON_BODY_LIMIT = 64 * 1024;
const SHA256 = Type.String({
  minLength: 64,
  maxLength: 64,
  pattern: "^[0-9a-f]{64}$",
});
const CURSOR = Type.String({
  minLength: 1,
  maxLength: 20,
  pattern: "^(0|[1-9][0-9]{0,19})$",
});
const idempotencyHeaders = Type.Object(
  { "idempotency-key": UUID },
  { additionalProperties: true },
);

type SourceAccess = "source" | "cleanup" | "enroll" | "remove";

const workspaceParams = object({ workspace_id: UUID });
const gateParams = object({ workspace_id: UUID, gate_id: UUID });
const emptyBody = object({});
const scopeBody = object({
  artifactId: UUID,
  archiveObjectId: UUID,
  archiveHash: SHA256,
  targetWorkspaceId: UUID,
});

export async function registerPortabilityTransfer(
  app: FastifyInstance,
  config: AppConfig,
  auth: AuthInstance,
  authPool: Pool,
  actions: PortabilityTransferActions | undefined,
) {
  const origin = new URL(config.publicUrl).origin;

  function assertOrigin(req: FastifyRequest) {
    if (req.headers.origin !== origin)
      throw new DomainError(403, "INVALID_ORIGIN");
  }

  function assertActions(): PortabilityTransferActions {
    if (!actions) throw new DomainError(503, "TRANSFER_UNAVAILABLE");
    return actions;
  }

  function noStore(_req: FastifyRequest, reply: FastifyReply) {
    reply.header("cache-control", "no-store");
    reply.header("vary", "Cookie");
  }

  async function principal(
    req: FastifyRequest,
    access: SourceAccess,
    enrollmentId?: string,
  ) {
    const workspaceId = (req.params as { workspace_id: string }).workspace_id;
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
      query: { disableCookieCache: true, disableRefresh: true },
    });
    if (!session?.user?.id || !session.session?.id)
      throw new DomainError(401, "AUTH_REQUIRED");
    const found = await authPool.query<{ role: string; lifecycle: string }>(
      `SELECT role, lifecycle
         FROM auth_workspace_memberships
        WHERE workspace_id = $1 AND user_id = $2 AND state = 'active'`,
      [workspaceId, session.user.id],
    );
    const row = found.rows[0];
    if (row?.role !== "owner") throw new DomainError(403, "FORBIDDEN");
    const renew = access === "enroll" && typeof enrollmentId === "string";
    const allowed =
      (access === "source" && row.lifecycle === "active") ||
      (access === "cleanup" && row.lifecycle === "transferred") ||
      (access === "remove" && row.lifecycle === "active") ||
      (access === "enroll" &&
        (row.lifecycle === "active" ||
          (renew && row.lifecycle === "importing")));
    if (!allowed) throw new DomainError(403, "FORBIDDEN");
    return { userId: session.user.id, sessionId: session.session.id };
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

    scope.post<{
      Params: { workspace_id: string };
      Body: { gateId: string; targetWorkspaceId: string };
    }>(
      "/api/v1/workspaces/:workspace_id/portability/transfers",
      {
        bodyLimit: JSON_BODY_LIMIT,
        schema: {
          params: workspaceParams,
          body: object({ gateId: UUID, targetWorkspaceId: UUID }),
        },
      },
      async (req, reply) => {
        const actor = await principal(req, "source");
        assertOrigin(req);
        const prepared = await assertActions().prepare(
          actor,
          req.params.workspace_id,
          req.body,
        );
        return reply.code(202).send(prepared);
      },
    );

    scope.post<{
      Params: { workspace_id: string; gate_id: string };
    }>(
      "/api/v1/workspaces/:workspace_id/portability/transfers/:gate_id/export",
      {
        bodyLimit: JSON_BODY_LIMIT,
        schema: {
          params: gateParams,
          headers: idempotencyHeaders,
          body: emptyBody,
        },
      },
      async (req, reply) => {
        const actor = await principal(req, "source");
        assertOrigin(req);
        const key = req.headers["idempotency-key"];
        if (typeof key !== "string")
          throw new DomainError(400, "VALIDATION_ERROR");
        const job = await assertActions().export(
          actor,
          req.params.workspace_id,
          { gateId: req.params.gate_id },
          key,
        );
        return reply.code(202).send(job);
      },
    );

    scope.post<{ Params: { workspace_id: string; gate_id: string } }>(
      "/api/v1/workspaces/:workspace_id/portability/transfers/:gate_id/cancel",
      {
        bodyLimit: JSON_BODY_LIMIT,
        schema: { params: gateParams, body: emptyBody },
      },
      async (req, reply) => {
        const actor = await principal(req, "source");
        assertOrigin(req);
        const canceled = await assertActions().cancel(
          actor,
          req.params.workspace_id,
          req.params.gate_id,
        );
        return reply.code(200).send(canceled);
      },
    );

    scope.post<{
      Params: { workspace_id: string; gate_id: string };
      Body: {
        artifactId: string;
        archiveObjectId: string;
        archiveHash: string;
        targetWorkspaceId: string;
      };
    }>(
      "/api/v1/workspaces/:workspace_id/portability/transfers/:gate_id/credential",
      {
        bodyLimit: JSON_BODY_LIMIT,
        schema: { params: gateParams, body: scopeBody },
      },
      async (req, reply) => {
        const actor = await principal(req, "source");
        assertOrigin(req);
        const issued = await assertActions().issue(actor, {
          workspaceId: req.params.workspace_id,
          gateId: req.params.gate_id,
          artifactId: req.body.artifactId,
          archiveObjectId: req.body.archiveObjectId,
          archiveHash: req.body.archiveHash,
          targetWorkspaceId: req.body.targetWorkspaceId,
        });
        return reply.code(201).send(issued);
      },
    );

    scope.post<{ Params: { workspace_id: string; gate_id: string } }>(
      "/api/v1/workspaces/:workspace_id/portability/transfers/:gate_id/revoke",
      {
        bodyLimit: JSON_BODY_LIMIT,
        schema: { params: gateParams, body: emptyBody },
      },
      async (req) => {
        const actor = await principal(req, "source");
        assertOrigin(req);
        return assertActions().revoke(
          actor,
          req.params.workspace_id,
          req.params.gate_id,
        );
      },
    );

    scope.post<{
      Params: { workspace_id: string; gate_id: string };
      Body: {
        artifactId: string;
        archiveObjectId: string;
        archiveHash: string;
        targetWorkspaceId: string;
        replayedThrough: { cursor: string; digest: string };
      };
    }>(
      "/api/v1/workspaces/:workspace_id/portability/transfers/:gate_id/finalize",
      {
        bodyLimit: JSON_BODY_LIMIT,
        schema: {
          params: gateParams,
          body: object({
            artifactId: UUID,
            archiveObjectId: UUID,
            archiveHash: SHA256,
            targetWorkspaceId: UUID,
            replayedThrough: object({ cursor: CURSOR, digest: SHA256 }),
          }),
        },
      },
      async (req) => {
        const actor = await principal(req, "source");
        assertOrigin(req);
        return assertActions().finalize(actor, {
          workspaceId: req.params.workspace_id,
          gateId: req.params.gate_id,
          artifactId: req.body.artifactId,
          archiveObjectId: req.body.archiveObjectId,
          archiveHash: req.body.archiveHash,
          targetWorkspaceId: req.body.targetWorkspaceId,
          replayedThrough: req.body.replayedThrough,
        });
      },
    );

    scope.post<{ Params: { workspace_id: string; gate_id: string } }>(
      "/api/v1/workspaces/:workspace_id/portability/transfers/:gate_id/cleanup",
      {
        bodyLimit: JSON_BODY_LIMIT,
        schema: { params: gateParams, body: emptyBody },
      },
      async (req, reply) => {
        const actor = await principal(req, "cleanup");
        assertOrigin(req);
        const erased = await assertActions().cleanup(
          actor,
          req.params.workspace_id,
          req.params.gate_id,
        );
        return reply.code(202).send(erased);
      },
    );

    scope.post<{
      Params: { workspace_id: string };
      Body: { sourceUrl: string; credential: string; enrollmentId?: string };
    }>(
      "/api/v1/workspaces/:workspace_id/portability/enrollment",
      {
        bodyLimit: JSON_BODY_LIMIT,
        schema: {
          params: workspaceParams,
          body: object({
            sourceUrl: Type.String({ minLength: 1, maxLength: 2048 }),
            credential: Type.String({ minLength: 1, maxLength: 128 }),
            enrollmentId: Type.Optional(UUID),
          }),
        },
      },
      async (req) => {
        const actor = await principal(req, "enroll", req.body?.enrollmentId);
        assertOrigin(req);
        return assertActions().enroll(actor, {
          workspaceId: req.params.workspace_id,
          sourceUrl: req.body.sourceUrl,
          credential: req.body.credential,
          ...(req.body.enrollmentId
            ? { enrollmentId: req.body.enrollmentId }
            : {}),
        });
      },
    );

    scope.post<{
      Params: { workspace_id: string };
      Body: { enrollmentId: string };
    }>(
      "/api/v1/workspaces/:workspace_id/portability/enrollment/remove",
      {
        bodyLimit: JSON_BODY_LIMIT,
        schema: {
          params: workspaceParams,
          body: object({ enrollmentId: UUID }),
        },
      },
      async (req) => {
        const actor = await principal(req, "remove");
        assertOrigin(req);
        return assertActions().remove(
          actor,
          req.params.workspace_id,
          req.body.enrollmentId,
        );
      },
    );
  });
}
