import { APIError } from "better-auth";
import { fromNodeHeaders } from "better-auth/node";
import { Type } from "@sinclair/typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  DomainError,
  object,
  requireRole,
  UUID,
} from "../../../../packages/contracts/src/common.js";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import type { PrivacyService } from "../../../../packages/domain/src/privacy/deletion.js";
import type { RetentionService } from "../../../../packages/domain/src/privacy/retention.js";
import { accountSecurity } from "../plugins/account-security.js";
import { getMember, type AuthInstance } from "../plugins/auth.js";

type PrivacyApi = Pick<
  PrivacyService,
  "requestDeletion" | "job" | "jobForAccount"
>;
type RetentionApi = Pick<RetentionService, "get" | "update">;

export async function registerPrivacy(
  app: FastifyInstance,
  config: AppConfig,
  auth: AuthInstance,
  authPool: Pool,
  privacy: PrivacyApi,
  retention: RetentionApi,
  options?: { available?: () => boolean },
) {
  const workspaceParams = object({ workspace_id: UUID });
  const identified = object({ workspace_id: UUID, id: UUID });
  const accountParams = object({ id: UUID });
  const password = Type.String({ minLength: 1, maxLength: 256 });
  const available = () => options?.available?.() ?? true;
  const member = (req: FastifyRequest) =>
    getMember(
      auth,
      authPool,
      req,
      (req.params as { workspace_id: string }).workspace_id,
    );

  function assertOrigin(req: FastifyRequest) {
    const origin = req.headers.origin;
    if (
      typeof origin !== "string" ||
      origin !== new URL(config.publicUrl).origin
    )
      throw new DomainError(403, "INVALID_ORIGIN");
  }

  function assertAvailable() {
    if (!available()) throw new DomainError(503, "PRIVACY_UNAVAILABLE");
  }

  async function reauthenticate(req: FastifyRequest, value: string) {
    try {
      await auth.api.verifyPassword({
        headers: fromNodeHeaders(req.headers),
        body: { password: value },
      });
    } catch (error) {
      if (error instanceof APIError)
        throw new DomainError(401, "REAUTH_REQUIRED");
      throw error;
    }
  }

  function noStore(_req: FastifyRequest, reply: FastifyReply) {
    reply.header("cache-control", "no-store");
    reply.header("vary", "Cookie");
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

    scope.delete<{
      Params: { workspace_id: string; id: string };
      Body: { password: string };
    }>(
      "/api/v1/workspaces/:workspace_id/visitors/:id",
      { schema: { params: identified, body: object({ password }) } },
      async (req, reply) => {
        const actor = await member(req);
        requireRole(actor, "admin");
        assertOrigin(req);
        await reauthenticate(req, req.body.password);
        assertAvailable();
        const job = await privacy.requestDeletion(actor, {
          kind: "visitor",
          id: req.params.id,
        });
        return reply.code(202).send(job);
      },
    );

    scope.delete<{
      Params: { workspace_id: string };
      Body: { password: string };
    }>(
      "/api/v1/workspaces/:workspace_id",
      { schema: { params: workspaceParams, body: object({ password }) } },
      async (req, reply) => {
        const actor = await member(req);
        requireRole(actor, "owner");
        assertOrigin(req);
        await reauthenticate(req, req.body.password);
        assertAvailable();
        const job = await privacy.requestDeletion(actor, { kind: "workspace" });
        return reply.code(202).send(job);
      },
    );

    scope.get<{ Params: { workspace_id: string; id: string } }>(
      "/api/v1/workspaces/:workspace_id/deletion-jobs/:id",
      { schema: { params: identified } },
      async (req) => privacy.job(await member(req), req.params.id),
    );

    scope.get<{ Params: { id: string } }>(
      "/api/v1/account/deletion-jobs/:id",
      { schema: { params: accountParams } },
      async (req) => {
        const session = await auth.api.getSession({
          headers: fromNodeHeaders(req.headers),
          query: { disableCookieCache: true, disableRefresh: true },
        });
        if (!session) throw new DomainError(401, "AUTH_REQUIRED");
        const security = await accountSecurity(
          authPool,
          session.session.id,
          session.user.id,
        );
        if (
          (security.required || security.enabled) &&
          !security.session_verified
        )
          throw new DomainError(403, "TOTP_REQUIRED");
        return privacy.jobForAccount(
          { userId: session.user.id },
          req.params.id,
        );
      },
    );

    scope.get<{ Params: { workspace_id: string } }>(
      "/api/v1/workspaces/:workspace_id/retention",
      { schema: { params: workspaceParams } },
      async (req) => {
        const actor = await member(req);
        requireRole(actor, "admin");
        const policy = await retention.get(actor);
        return { ...policy, available: available() };
      },
    );

    scope.patch<{
      Params: { workspace_id: string };
      Body: { days: number; expected_version: number };
    }>(
      "/api/v1/workspaces/:workspace_id/retention",
      {
        schema: {
          params: workspaceParams,
          body: object({
            days: Type.Integer({ minimum: 1, maximum: 36500 }),
            expected_version: Type.Integer({ minimum: 1 }),
          }),
        },
      },
      async (req) => {
        const actor = await member(req);
        requireRole(actor, "admin");
        assertOrigin(req);
        assertAvailable();
        return retention.update(actor, {
          days: req.body.days,
          expected_version: req.body.expected_version,
        });
      },
    );
  });
}
