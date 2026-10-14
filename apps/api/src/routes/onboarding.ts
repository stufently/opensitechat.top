import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { Type } from "@sinclair/typebox";
import { APIError } from "better-auth";
import { fromNodeHeaders } from "better-auth/node";
import {
  DomainError,
  UUID,
  object,
  requireRole,
} from "../../../../packages/contracts/src/common.js";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import { OnboardingService } from "../../../../packages/domain/src/sites/onboarding.js";
import { DomainChallengeService } from "../../../../packages/domain/src/sites/domains.js";
import type { DomainProofPort } from "../../../../packages/domain/src/ports/domain-proof.js";
import { createDomainProofPort } from "../../../../packages/adapters/src/network/domain-proof.js";
import { memberTx } from "../../../../packages/domain/src/workspaces/service.js";
import { getMember, type AuthInstance } from "../plugins/auth.js";

const NameBody = object({
  name: Type.String({ minLength: 1, maxLength: 120 }),
});
const Password = Type.String({ minLength: 1, maxLength: 256 });
const OriginBody = object({
  origin: Type.String({ minLength: 1, maxLength: 300 }),
  password: Password,
});
const IssueBody = object({
  origin: Type.String({ minLength: 1, maxLength: 300 }),
  method: Type.Union([Type.Literal("dns"), Type.Literal("file")]),
  password: Password,
});
const VerifyBody = object({ password: Password });
const SiteParams = object({ workspace_id: UUID, site_id: UUID });
const ChallengeParams = object({
  workspace_id: UUID,
  site_id: UUID,
  challenge_id: UUID,
});

type SitePath = { workspace_id: string; site_id: string };

function noStore(reply: FastifyReply) {
  return reply.header("cache-control", "no-store");
}

function canonicalOrigin(req: FastifyRequest, config: AppConfig) {
  if (req.headers.origin !== new URL(config.publicUrl).origin) {
    throw new DomainError(403, "INVALID_ORIGIN");
  }
}

function denyBearer(req: FastifyRequest) {
  if (req.headers.authorization !== undefined) {
    throw new DomainError(403, "FORBIDDEN");
  }
}

export function registerOnboarding(
  app: FastifyInstance,
  config: AppConfig,
  auth: AuthInstance,
  authPool: Pool,
  pool: Pool,
  port: DomainProofPort = createDomainProofPort(),
) {
  const onboarding = new OnboardingService(pool, authPool, config.mode);
  const domains = new DomainChallengeService(pool, port, {
    hashingKey: config.hashingKey,
  });
  const prefix = "/api/v1/workspaces/:workspace_id/sites/:site_id";

  const actor = async (req: FastifyRequest) => {
    denyBearer(req);
    const member = await getMember(
      auth,
      authPool,
      req,
      (req.params as SitePath).workspace_id,
    );
    requireRole(member, "admin");
    return member;
  };

  const confirmPassword = async (req: FastifyRequest, password: string) => {
    try {
      await auth.api.verifyPassword({
        headers: fromNodeHeaders(req.headers),
        body: { password },
      });
    } catch (error) {
      if (error instanceof APIError)
        throw new DomainError(401, "REAUTH_REQUIRED");
      throw error;
    }
  };

  app.get("/api/v1/onboarding", async (_req, reply) => {
    noStore(reply);
    return {
      enabled: config.mode === "saas" && config.signup,
      email_configured: !!config.smtpUrl,
      mode: config.mode,
    };
  });

  app.post<{ Body: { name: string } }>(
    "/api/v1/workspaces",
    { schema: { body: NameBody } },
    async (req, reply) => {
      noStore(reply);
      if (!(config.mode === "saas" && config.signup)) {
        throw new DomainError(403, "SIGNUP_DISABLED");
      }
      denyBearer(req);
      canonicalOrigin(req, config);
      const session = await auth.api.getSession({
        headers: fromNodeHeaders(req.headers),
        query: { disableCookieCache: true, disableRefresh: true },
      });
      if (!session) throw new DomainError(401, "AUTH_REQUIRED");
      const created = await onboarding.provision(
        session.user.id,
        req.body.name,
      );
      return reply.code(201).send({ workspace_id: created.workspaceId });
    },
  );

  app.get<{ Params: SitePath }>(
    `${prefix}/domain`,
    { schema: { params: SiteParams } },
    async (req, reply) => {
      noStore(reply);
      return memberTx(pool, await actor(req), async (tx, current) => {
        requireRole(current, "admin");
        const row = (
          await tx.query(
            `SELECT s.public_key,
                    public.visitor_site_admitted(s.id, NULL) AS admitted,
                    COALESCE(
                      (SELECT json_agg(
                         json_build_object('origin', o.origin, 'verified_at', o.verified_at)
                         ORDER BY o.origin
                       )
                       FROM site_origins o
                       WHERE o.workspace_id = s.workspace_id AND o.site_id = s.id),
                      '[]'::json
                    ) AS origins
             FROM sites s
             WHERE s.id = $1`,
            [req.params.site_id],
          )
        ).rows[0] as
          | { public_key: string; admitted: boolean; origins: unknown }
          | undefined;
        if (!row) throw new DomainError(404, "NOT_FOUND");
        return {
          public_key: row.public_key,
          status: row.admitted === true ? "admitted" : "gated",
          origins: row.origins,
        };
      });
    },
  );

  app.post<{
    Params: SitePath;
    Body: { origin: string; method: "dns" | "file"; password: string };
  }>(
    `${prefix}/domain-challenges`,
    { schema: { params: SiteParams, body: IssueBody } },
    async (req, reply) => {
      noStore(reply);
      canonicalOrigin(req, config);
      const member = await actor(req);
      await confirmPassword(req, req.body.password);
      const issued = await domains.issue(member, req.params.site_id, {
        origin: req.body.origin,
        method: req.body.method,
      });
      return reply.code(201).send(issued);
    },
  );

  app.post<{
    Params: SitePath & { challenge_id: string };
    Body: { password: string };
  }>(
    `${prefix}/domain-challenges/:challenge_id/verify`,
    { schema: { params: ChallengeParams, body: VerifyBody } },
    async (req, reply) => {
      noStore(reply);
      canonicalOrigin(req, config);
      const member = await actor(req);
      await confirmPassword(req, req.body.password);
      const verified = await domains.verify(
        member,
        req.params.challenge_id,
        async () => getMember(auth, authPool, req, req.params.workspace_id),
        req.params.site_id,
      );
      return reply.send(verified);
    },
  );

  app.post<{ Params: SitePath; Body: { origin: string; password: string } }>(
    `${prefix}/domain/revoke`,
    { schema: { params: SiteParams, body: OriginBody } },
    async (req, reply) => {
      noStore(reply);
      canonicalOrigin(req, config);
      const member = await actor(req);
      await confirmPassword(req, req.body.password);
      const revoked = await domains.revoke(
        member,
        req.params.site_id,
        req.body.origin,
      );
      return reply.send(revoked);
    },
  );
}
