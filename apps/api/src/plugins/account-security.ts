import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { APIError, type DBAdapter, type BetterAuthOptions } from "better-auth";
import type { Pool, PoolClient } from "pg";
import { DomainError } from "../../../../packages/contracts/src/common.js";

export type VerifiedFactor = {
  id: string;
  userId: string;
  fingerprint: string;
};
type Capture = {
  pool: Pool;
  locks: Pool;
  verifying: boolean;
  factor?: VerifiedFactor;
  userId?: string;
  client?: PoolClient;
};
const verification = new AsyncLocalStorage<Capture>();
async function ensureFactorLock(context: Capture, userId: string) {
  if (context.userId && context.userId !== userId) changed();
  if (context.client) return;
  context.userId = userId;
  const client = await context.locks.connect();
  context.client = client;
  await client.query("SET lock_timeout='10s'");
  await client.query(
    "SELECT pg_advisory_lock(hashtextextended('opensitechat.factor:'||$1,0))",
    [userId],
  );
}
export async function withFactorOperation<T>(
  pool: Pool,
  locks: Pool,
  userId: string | undefined,
  verifying: boolean,
  action: (factor: () => VerifiedFactor | undefined) => Promise<T>,
) {
  const context: Capture = { pool, locks, verifying };
  return verification.run(context, async () => {
    try {
      if (userId) await ensureFactorLock(context, userId);
      return await action(() => context.factor);
    } finally {
      if (context.client) {
        let reusable = false;
        try {
          await context.client.query(
            "SELECT pg_advisory_unlock(hashtextextended('opensitechat.factor:'||$1,0))",
            [context.userId],
          );
          await context.client.query("RESET lock_timeout");
          reusable = true;
        } finally {
          context.client.release(!reusable);
        }
      }
    }
  });
}
function changed(): never {
  throw APIError.from("CONFLICT", {
    code: "FACTOR_CHANGED",
    message: "The authentication factor changed. Try again.",
  });
}
async function captureFactor(pool: Pool, model: string, value: unknown) {
  const context = verification.getStore();
  if (
    !context ||
    context.pool !== pool ||
    model !== "twoFactor" ||
    value === null
  )
    return;
  const row = value as Record<string, unknown>;
  if (
    typeof row.id !== "string" ||
    typeof row.userId !== "string" ||
    typeof row.secret !== "string"
  )
    changed();
  await ensureFactorLock(context, row.userId);
  const factor: VerifiedFactor = {
    id: row.id,
    userId: row.userId,
    fingerprint: createHash("sha256").update(row.secret).digest("hex"),
  };
  if (context.factor) {
    if (
      context.factor.id !== factor.id ||
      context.factor.userId !== factor.userId ||
      context.factor.fingerprint !== factor.fingerprint
    )
      changed();
    return;
  }
  const current = await pool.query(
    'SELECT 1 FROM "twoFactor" t WHERE t.id=$1 AND t."userId"=$2 AND encode(digest(t.secret,\'sha256\'),\'hex\')=$3 AND (SELECT count(*) FROM "twoFactor" WHERE "userId"=$2)=1',
    [factor.id, factor.userId, factor.fingerprint],
  );
  if (!current.rows.length) changed();
  if (context.verifying) {
    const reserved = await pool.query(
      "INSERT INTO auth_factor_attempts(user_id,window_started_at,attempts)VALUES($1,now(),1)ON CONFLICT(user_id)DO UPDATE SET window_started_at=CASE WHEN auth_factor_attempts.window_started_at+interval '10 minutes'<=now()THEN now()ELSE auth_factor_attempts.window_started_at END,attempts=CASE WHEN auth_factor_attempts.window_started_at+interval '10 minutes'<=now()THEN 1 ELSE auth_factor_attempts.attempts+1 END WHERE auth_factor_attempts.window_started_at+interval '10 minutes'<=now()OR auth_factor_attempts.attempts<10 RETURNING attempts",
      [factor.userId],
    );
    if (!reserved.rows.length)
      throw APIError.from("TOO_MANY_REQUESTS", {
        code: "FACTOR_VERIFICATION_RATE_LIMITED",
        message: "Too many verification attempts. Try again later.",
      });
  }
  context.factor = factor;
}
export function captureAuthAdapter(
  pool: Pool,
  original: (options: BetterAuthOptions) => DBAdapter<BetterAuthOptions>,
) {
  return (options: BetterAuthOptions) => {
    const adapter = original(options);
    const findOne = adapter.findOne.bind(adapter);
    adapter.findOne = async <T>(
      input: Parameters<DBAdapter["findOne"]>[0],
    ): Promise<T | null> => {
      const result = await findOne<T>(input);
      await captureFactor(pool, input.model, result);
      return result;
    };
    return adapter;
  };
}
export async function recordFactorProof(
  pool: Pool,
  sessionId: string,
  userId: string,
  factor: VerifiedFactor,
) {
  if (factor.userId !== userId) return false;
  const result = await pool.query(
    'INSERT INTO auth_factor_session_proofs(session_id,user_id,factor_id,factor_fingerprint,verified_at)SELECT s.id,u.id,t.id,$4,now()FROM session s JOIN "user" u ON u.id=s."userId" JOIN "twoFactor" t ON t."userId"=u.id WHERE s.id=$1 AND u.id=$2 AND s."expiresAt">now()AND u."twoFactorEnabled" IS TRUE AND t.verified IS TRUE AND t.id=$3 AND encode(digest(t.secret,\'sha256\'),\'hex\')=$4 AND (SELECT count(*)FROM "twoFactor" WHERE "userId"=u.id)=1 ON CONFLICT(session_id)DO UPDATE SET user_id=EXCLUDED.user_id,factor_id=EXCLUDED.factor_id,factor_fingerprint=EXCLUDED.factor_fingerprint,verified_at=EXCLUDED.verified_at RETURNING session_id',
    [sessionId, userId, factor.id, factor.fingerprint],
  );
  return result.rows.length === 1;
}
export type AccountSecurity = {
  enabled: boolean;
  verified: boolean;
  session_verified: boolean;
  required: boolean;
};
export async function accountSecurity(
  pool: Pool,
  sessionId: string,
  userId: string,
): Promise<AccountSecurity> {
  const row = (
    await pool.query(
      `SELECT COALESCE(u."twoFactorEnabled",false)AS enabled,
      EXISTS(SELECT 1 FROM "twoFactor" t WHERE t."userId"=u.id AND t.verified IS TRUE AND (SELECT count(*)FROM "twoFactor" WHERE "userId"=u.id)=1)AS verified,
      EXISTS(SELECT 1 FROM auth_factor_session_proofs p JOIN "twoFactor" t ON t.id=p.factor_id AND t."userId"=p.user_id WHERE p.session_id=s.id AND p.user_id=u.id AND u."twoFactorEnabled" IS TRUE AND t.verified IS TRUE AND encode(digest(t.secret,'sha256'),'hex')=p.factor_fingerprint AND (SELECT count(*)FROM "twoFactor" WHERE "userId"=u.id)=1)AS session_verified,
      EXISTS(SELECT 1 FROM auth_workspace_memberships m WHERE m.user_id=u.id AND m.state='active' AND m.lifecycle='active' AND m.mode='saas' AND m.role IN('owner','admin'))AS required
      FROM session s JOIN "user" u ON u.id=s."userId" WHERE s.id=$1 AND u.id=$2 AND s."expiresAt">now()`,
      [sessionId, userId],
    )
  ).rows[0];
  if (!row) throw new DomainError(401, "AUTH_REQUIRED");
  return {
    enabled: row.enabled,
    verified: row.verified,
    session_verified: row.session_verified,
    required: row.required,
  };
}
