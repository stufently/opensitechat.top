import { betterAuth } from "better-auth";
import { twoFactor as twoFactorPlugin } from "better-auth/plugins";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { drizzle } from "drizzle-orm/node-postgres";
import { fromNodeHeaders } from "better-auth/node";
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { sendSMTP } from "../../../../packages/adapters/src/mail/transport.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import {
  DomainError,
  type Member,
} from "../../../../packages/contracts/src/common.js";
import * as schema from "../../../../packages/db/src/schema/auth.js";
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
    database: drizzleAdapter(drizzle(pool, { schema }), {
      provider: "pg",
      schema,
    }),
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
  const session = await auth.api.getSession({
    headers: fromNodeHeaders(request.headers),
  });
  if (!session) throw new DomainError(401, "AUTH_REQUIRED");
  const row = (
    await pool.query(
      "SELECT * FROM auth_workspace_memberships WHERE workspace_id=$1 AND user_id=$2 AND state='active' AND lifecycle='active'",
      [workspaceId, session.user.id],
    )
  ).rows[0];
  if (!row) throw new DomainError(404, "NOT_FOUND");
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
  app.route({
    method: ["GET", "POST"],
    url: "/api/auth/*",
    handler: async (req, reply) => {
      if (
        decodeURIComponent(new URL(req.url, c.publicUrl).pathname).replace(
          /\/+$/,
          "",
        ) === "/api/auth/sign-up/email" &&
        !c.signup
      )
        throw new DomainError(403, "SIGNUP_DISABLED");
      const url = new URL(req.url, c.publicUrl);
      const response = await auth.handler(
        new Request(url, {
          method: req.method,
          headers: fromNodeHeaders(req.headers),
          ...(req.body ? { body: JSON.stringify(req.body) } : {}),
        }),
      );
      reply.code(response.status);
      for (const [key, value] of response.headers)
        if (key !== "set-cookie") reply.header(key, value);
      const cookies = response.headers.getSetCookie();
      if (cookies.length) reply.header("set-cookie", cookies);
      return reply.send(await response.text());
    },
  });
  app.get("/api/v1/setup", async () => ({
    installed: Boolean(
      (await pool.query("SELECT owner_id FROM installation WHERE id=1")).rows[0]
        ?.owner_id,
    ),
    email_configured: Boolean(c.smtpUrl),
    mode: c.mode,
  }));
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
      const provided = String(req.headers["x-setup-token"] ?? "");
      const suppliedBytes = Buffer.from(provided),
        expectedBytes = Buffer.from(c.setupToken);
      if (
        suppliedBytes.length !== expectedBytes.length ||
        !timingSafeEqual(suppliedBytes, expectedBytes)
      )
        throw new DomainError(403, "INVALID_SETUP_TOKEN");
      const claim = randomUUID();
      const inserted = await pool.query(
        "INSERT INTO installation(id,claim)VALUES(1,$1)ON CONFLICT DO NOTHING RETURNING id",
        [claim],
      );
      if (!inserted.rows.length)
        throw new DomainError(409, "ALREADY_INSTALLED");
      try {
        const result = await auth.api.signUpEmail({
          body: {
            email: req.body.email,
            password: req.body.password,
            name: req.body.name,
          },
        });
        await pool.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [
          result.user.id,
        ]);
        const workspace = (
          await pool.query("SELECT create_workspace($1,$2,$3)AS id", [
            result.user.id,
            req.body.workspace_name,
            c.mode,
          ])
        ).rows[0].id;
        await pool.query(
          "UPDATE installation SET owner_id=$1,workspace_id=$2 WHERE id=1 AND claim=$3",
          [result.user.id, workspace, claim],
        );
        return reply.code(201).send({ workspace_id: workspace });
      } catch (e) {
        await pool.query(
          "DELETE FROM installation WHERE id=1 AND claim=$1 AND owner_id IS NULL",
          [claim],
        );
        throw e;
      }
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
