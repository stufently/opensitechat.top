import { betterAuth } from "better-auth";
import { twoFactor as twoFactorPlugin } from "better-auth/plugins";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { drizzle } from "drizzle-orm/node-postgres";
import { fromNodeHeaders } from "better-auth/node";
import { applySetCookies } from "better-auth/cookies";
import {
  accountSecurity,
  captureAuthAdapter,
  recordFactorProof,
  withFactorOperation,
} from "./account-security.js";
import { tokenActor } from "./api-tokens.js";
import { randomUUID, createHash, timingSafeEqual } from "node:crypto";
import { Pool } from "pg";
import { sendSMTP } from "../../../../packages/adapters/src/mail/transport.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import {
  DomainError,
  type Member,
} from "../../../../packages/contracts/src/common.js";
import * as schema from "../../../../packages/db/src/schema/auth.js";
import {
  readOperationsState,
  writeOperationsState,
} from "../../../../packages/contracts/src/operations.js";
export function createAuth(pool: Pool, c: AppConfig) {
  const mail = async (to: string, url: string, subject: string) => {
    if (!c.smtpUrl) throw new DomainError(503, "EMAIL_NOT_CONFIGURED");
    await sendSMTP(c, { to, subject, text: `${subject}\n${url}` });
  };
  return betterAuth({
    logger: { disabled: true },
    baseURL: c.publicUrl,
    secret: c.authSecret,
    trustedOrigins: [c.publicUrl],
    database: captureAuthAdapter(
      pool,
      drizzleAdapter(drizzle(pool, { schema }), {
        provider: "pg",
        schema,
      }),
    ),
    advanced: {
      database: { generateId: () => randomUUID() },
      useSecureCookies: new URL(c.publicUrl).protocol === "https:",
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
      requireEmailVerification: c.mode === "saas",
      sendResetPassword: async ({ user, url }) =>
        mail(user.email, url, "Reset your password"),
      revokeSessionsOnPasswordReset: true,
    },
    emailVerification: {
      sendVerificationEmail: async ({ user, url }) =>
        mail(user.email, url, "Verify your email"),
    },
    plugins: [twoFactorPlugin()],
  });
}
export type AuthInstance = ReturnType<typeof createAuth>;
export async function getMember(
  auth: AuthInstance,
  pool: Pool,
  request: FastifyRequest,
  workspaceId: string,
): Promise<Member> {
  if (request.headers.authorization !== undefined)
    return tokenActor(request, workspaceId);
  const session = await auth.api.getSession({
    headers: fromNodeHeaders(request.headers),
    query: { disableCookieCache: true, disableRefresh: true },
  });
  if (!session) throw new DomainError(401, "AUTH_REQUIRED");
  const row = (
    await pool.query(
      "SELECT * FROM auth_workspace_memberships WHERE workspace_id=$1 AND user_id=$2 AND state='active' AND lifecycle='active'",
      [workspaceId, session.user.id],
    )
  ).rows[0];
  if (!row) throw new DomainError(404, "NOT_FOUND");
  if (row.mode === "saas" && (row.role === "owner" || row.role === "admin")) {
    const security = await accountSecurity(
      pool,
      session.session.id,
      session.user.id,
    );
    if (!security.session_verified) throw new DomainError(403, "TOTP_REQUIRED");
  }
  return {
    kind: "member",
    userId: session.user.id,
    membershipId: row.id,
    workspaceId,
    role: row.role,
  };
}
export async function registerAuth(
  app: FastifyInstance,
  c: AppConfig,
  pool: Pool,
  auth = createAuth(pool, c),
) {
  const factorLocks = new Pool({
    connectionString: c.authUrl,
    max: 3,
    connectionTimeoutMillis: 5000,
    query_timeout: 15000,
  });
  app.decorate("factorLocks", factorLocks);
  app.addHook("onClose", async () => factorLocks.end());
  const ensureBootstrap = async () => {
    await pool.query(
      "INSERT INTO setup_bootstrap(id,token_hash,expires_at)VALUES(1,$1,now()+interval '30 minutes')ON CONFLICT DO NOTHING",
      [createHash("sha256").update(c.setupToken).digest("hex")],
    );
  };
  try {
    const state = await readOperationsState(c.operationsStatePath);
    if (
      !state ||
      state.stage === "idle" ||
      (state.kind === "install" && state.stage === "awaiting_setup")
    )
      await ensureBootstrap();
  } catch {
    /* An invalid operational gate must not cause startup writes. */
  }
  app.route({
    method: ["GET", "POST"],
    url: "/api/auth/*",
    handler: async (req, reply) => {
      const url = new URL(req.url, c.publicUrl);
      if (
        c.mode === "selfhosted" &&
        !c.signup &&
        req.url.startsWith("/api/auth/sign-up/")
      )
        throw new DomainError(403, "SIGNUP_DISABLED");
      if (/%|\\|\/\//.test(url.pathname))
        throw new DomainError(400, "INVALID_AUTH_PATH");
      url.pathname = url.pathname.replace(/\/+$/, "");
      const path = url.pathname;
      if (path === "/api/auth/sign-up/email" && !c.signup)
        throw new DomainError(403, "SIGNUP_DISABLED");
      const headers = fromNodeHeaders(req.headers);
      const factorOperation =
        req.method === "POST" && path.startsWith("/api/auth/two-factor/");
      const verifying =
        factorOperation &&
        [
          "/api/auth/two-factor/verify-totp",
          "/api/auth/two-factor/verify-backup-code",
        ].includes(path);
      const current = factorOperation
        ? await auth.api.getSession({
            headers,
            query: { disableCookieCache: true, disableRefresh: true },
          })
        : undefined;
      const run = async (
        selected: () =>
          | import("./account-security.js").VerifiedFactor
          | undefined,
      ) => {
        if (
          factorOperation &&
          [
            "/api/auth/two-factor/get-totp-uri",
            "/api/auth/two-factor/generate-backup-codes",
            "/api/auth/two-factor/disable",
          ].includes(path)
        ) {
          if (!current) throw new DomainError(401, "AUTH_REQUIRED");
          const security = await accountSecurity(
            pool,
            current.session.id,
            current.user.id,
          );
          if (path.endsWith("/disable") && security.required)
            throw new DomainError(403, "TOTP_REQUIRED_BY_WORKSPACE");
          const factors = (
            await pool.query(
              'SELECT count(*)::integer AS count,COALESCE(bool_or(verified),false) AS verified FROM "twoFactor" WHERE "userId"=$1',
              [current.user.id],
            )
          ).rows[0];
          if (
            factors.count > 1 ||
            ((security.enabled || factors.verified) &&
              !security.session_verified)
          )
            throw new DomainError(403, "TOTP_REQUIRED");
        }
        const response = await auth.handler(
          new Request(url, {
            method: req.method,
            headers,
            ...(req.body ? { body: JSON.stringify(req.body) } : {}),
          }),
        );
        if (
          verifying &&
          response.ok &&
          !(req.body as { disableSession?: boolean } | undefined)
            ?.disableSession
        ) {
          const merged = new Headers(headers);
          applySetCookies(merged, response.headers.getSetCookie());
          const session = await auth.api.getSession({
            headers: merged,
            query: { disableCookieCache: true, disableRefresh: true },
          });
          const factor = selected();
          if (
            !factor ||
            !session ||
            !(await recordFactorProof(
              pool,
              session.session.id,
              session.user.id,
              factor,
            ))
          )
            throw new DomainError(409, "FACTOR_CHANGED");
        }
        return response;
      };
      const response = factorOperation
        ? await withFactorOperation(
            pool,
            factorLocks,
            current?.user.id,
            verifying,
            run,
          )
        : await run(() => undefined);
      reply.header("cache-control", "no-store");
      reply.code(response.status);
      for (const [key, value] of response.headers)
        if (key !== "set-cookie") reply.header(key, value);
      const cookies = response.headers.getSetCookie();
      if (cookies.length) reply.header("set-cookie", cookies);
      return reply.send(await response.text());
    },
  });
  app.get("/api/v1/account/security", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
      query: { disableCookieCache: true, disableRefresh: true },
    });
    if (!session) throw new DomainError(401, "AUTH_REQUIRED");
    return accountSecurity(pool, session.session.id, session.user.id);
  });
  app.get("/api/v1/setup", async () => {
    await ensureBootstrap();
    const installed = Boolean(
      (await pool.query("SELECT owner_id FROM installation WHERE id=1")).rows[0]
        ?.owner_id,
    );
    const bootstrap = (
      await pool.query(
        "SELECT expires_at,expires_at<=now()AS expired FROM setup_bootstrap WHERE id=1",
      )
    ).rows[0];
    return {
      installed,
      email_configured: Boolean(c.smtpUrl),
      mode: c.mode,
      setup_expires_at: installed ? null : bootstrap.expires_at.toISOString(),
      setup_token_expired: !installed && bootstrap.expired,
    };
  });
  app.post<{
    Body: {
      email: string;
      password: string;
      name: string;
      workspace_name: string;
    };
  }>(
    "/api/v1/setup",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["email", "password", "name", "workspace_name"],
          properties: {
            email: { type: "string", format: "email" },
            password: { type: "string", minLength: 12, maxLength: 128 },
            name: { type: "string", minLength: 1, maxLength: 120 },
            workspace_name: { type: "string", minLength: 1, maxLength: 120 },
          },
        },
      },
    },
    async (req, reply) => {
      await ensureBootstrap();
      const workspace = await initializeOwner(
        pool,
        auth,
        c,
        String(req.headers["x-setup-token"] ?? ""),
        req.body,
      );
      return reply.code(201).send({ workspace_id: workspace });
    },
  );
  app.get("/api/v1/workspaces", async (req) => {
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });
    if (!session) throw new DomainError(401, "AUTH_REQUIRED");
    return {
      items: (
        await pool.query(
          "SELECT workspace_id AS id,workspace_name AS name,role,id AS membership_id FROM auth_workspace_memberships WHERE user_id=$1 AND state='active' AND lifecycle='active' ORDER BY workspace_name,workspace_id",
          [session.user.id],
        )
      ).rows,
    };
  });
  return auth;
}

export async function initializeOwner(
  pool: Pool,
  auth: AuthInstance,
  c: AppConfig,
  provided: string,
  body: {
    email: string;
    password: string;
    name: string;
    workspace_name: string;
  },
): Promise<string> {
  const client = await pool.connect();
  let locked = false,
    transaction = false;
  try {
    locked = (
      await client.query("SELECT pg_try_advisory_lock(710091)AS acquired")
    ).rows[0].acquired;
    if (!locked) throw new DomainError(409, "SETUP_IN_PROGRESS");
    const bootstrap = (
      await client.query(
        "SELECT token_hash,expires_at<=now()AS expired FROM setup_bootstrap WHERE id=1",
      )
    ).rows[0];
    const supplied = createHash("sha256").update(provided).digest();
    if (
      !bootstrap ||
      !timingSafeEqual(supplied, Buffer.from(bootstrap.token_hash, "hex"))
    )
      throw new DomainError(403, "INVALID_SETUP_TOKEN");
    if (
      (await client.query("SELECT owner_id FROM installation WHERE id=1"))
        .rows[0]?.owner_id
    )
      throw new DomainError(409, "ALREADY_INSTALLED");
    if (bootstrap.expired) throw new DomainError(403, "SETUP_TOKEN_EXPIRED");
    const state = await readOperationsState(c.operationsStatePath);
    if (
      state &&
      state.stage !== "idle" &&
      !(state.kind === "install" && state.stage === "awaiting_setup")
    )
      throw new DomainError(503, "MAINTENANCE");
    const claim = randomUUID();
    const result = await auth.api.signUpEmail({
      body: { email: body.email, password: body.password, name: body.name },
    });
    await client.query("BEGIN");
    transaction = true;
    await client.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [
      result.user.id,
    ]);
    const workspace = (
      await client.query("SELECT create_workspace($1,$2,$3)AS id", [
        result.user.id,
        body.workspace_name,
        c.mode,
      ])
    ).rows[0].id;
    await client.query(
      "INSERT INTO installation(id,claim,owner_id,workspace_id)VALUES(1,$1,$2,$3)ON CONFLICT(id)DO UPDATE SET claim=excluded.claim,owner_id=excluded.owner_id,workspace_id=excluded.workspace_id WHERE installation.owner_id IS NULL",
      [claim, result.user.id, workspace],
    );
    await client.query(
      "UPDATE setup_bootstrap SET consumed_at=now()WHERE id=1",
    );
    await client.query("COMMIT");
    transaction = false;
    if (
      state &&
      state.kind === "install" &&
      state.stage === "awaiting_setup" &&
      c.operationsStatePath
    ) {
      await writeOperationsState(c.operationsStatePath, {
        ...state,
        stage: "idle",
        updated_at: new Date().toISOString(),
      });
    }
    return workspace;
  } finally {
    if (transaction) await client.query("ROLLBACK").catch(() => {});
    if (locked)
      await client.query("SELECT pg_advisory_unlock(710091)").catch(() => {});
    client.release();
  }
}
