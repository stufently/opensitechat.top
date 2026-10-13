import type { Pool } from "pg";
import { DomainError } from "../../../../contracts/src/common.js";
import type { TransferPrincipal } from "./finalizer.js";
export const FRESH_OWNER_SQL = `
SELECT m.id::text AS membership_id
FROM "session" AS s
INNER JOIN "user" AS u
  ON u.id = s."userId"
 AND u.id = $2
 AND u."twoFactorEnabled" IS TRUE
INNER JOIN auth_workspace_memberships AS m
  ON m.user_id = u.id
 AND m.workspace_id = $3::uuid
 AND m.role = 'owner'
 AND m.state = 'active'
 AND m.lifecycle = 'active'
WHERE s.id = $1
  AND s."userId" = $2
  AND s."expiresAt" > statement_timestamp()
  AND (
    SELECT count(*)
    FROM "twoFactor" AS f
    WHERE f."userId" = u.id
  ) = 1
  AND EXISTS (
    SELECT 1
    FROM "twoFactor" AS f
    INNER JOIN auth_factor_session_proofs AS p
      ON p.session_id = s.id
     AND p.user_id = u.id
     AND p.factor_id = f.id
     AND p.factor_fingerprint = encode(digest(f.secret, 'sha256'), 'hex')
     AND p.verified_at <= statement_timestamp()
     AND p.verified_at >= statement_timestamp() - interval '5 minutes'
    WHERE f."userId" = u.id
      AND f.verified IS TRUE
  )
`;

export class FreshTransferOwnerSessions {
  constructor(private readonly auth: Pool) {}
  active<T>(
    principal: TransferPrincipal,
    workspaceId: string,
    action: (owner: {
      membershipId: string;
      recheck: () => Promise<void>;
    }) => Promise<T>,
  ) {
    return this.run(principal, workspaceId, "active", action);
  }
  transferred<T>(
    principal: TransferPrincipal,
    workspaceId: string,
    action: (owner: {
      membershipId: string;
      recheck: () => Promise<void>;
    }) => Promise<T>,
  ) {
    return this.run(principal, workspaceId, "transferred", action);
  }
  /** Credential-only renewal keeps the existing enrolled proof immutable. */
  enrollmentRenewal<T>(
    principal: TransferPrincipal,
    workspaceId: string,
    action: (owner: {
      membershipId: string;
      recheck: () => Promise<void>;
    }) => Promise<T>,
  ) {
    return this.run(principal, workspaceId, "enrollment-renewal", action);
  }
  private async run<T>(
    principal: TransferPrincipal,
    workspaceId: string,
    lifecycle: "active" | "transferred" | "enrollment-renewal",
    action: (owner: {
      membershipId: string;
      recheck: () => Promise<void>;
    }) => Promise<T>,
  ): Promise<T> {
    const denied = () => new DomainError(403, "FRESH_MFA_REQUIRED");
    if (
      !principal ||
      typeof principal.userId !== "string" ||
      typeof principal.sessionId !== "string" ||
      !principal.userId ||
      principal.userId.length > 256 ||
      !principal.sessionId ||
      principal.sessionId.length > 256 ||
      !/^[0-9a-f-]{36}$/.test(workspaceId)
    )
      throw denied();
    const client = await this.auth.connect();
    let locked = false,
      reusable = false;
    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      await client.query("SET lock_timeout='10s'");
      await client.query(
        "SELECT pg_advisory_lock(hashtextextended('opensitechat.factor:'||$1,0))",
        [principal.userId],
      );
      locked = true;
      const current = async () => {
        const result = await client.query(
          lifecycle === "active"
            ? FRESH_OWNER_SQL
            : FRESH_OWNER_SQL.replace(
                "m.lifecycle = 'active'",
                lifecycle === "transferred"
                  ? "m.lifecycle = 'transferred'"
                  : "m.lifecycle IN ('active','importing')",
              ),
          [principal.sessionId, principal.userId, workspaceId],
        );
        if (result.rowCount !== 1) throw denied();
        return result.rows[0]!.membership_id as string;
      };
      const membershipId = await current();
      outcome = {
        ok: true,
        value: await action({
          membershipId,
          recheck: async () => {
            if ((await current()) !== membershipId) throw denied();
          },
        }),
      };
    } catch (error) {
      outcome = { ok: false, error };
    }
    try {
      if (locked) {
        const unlocked = await client.query(
          "SELECT pg_advisory_unlock(hashtextextended('opensitechat.factor:'||$1,0)) AS ok",
          [principal.userId],
        );
        if (unlocked.rows[0]?.ok !== true)
          throw new Error("TRANSFER_AUTH_UNLOCK_FAILED");
        await client.query("RESET lock_timeout");
        reusable = true;
      }
    } catch (error) {
      if (outcome.ok) outcome = { ok: false, error };
    } finally {
      client.release(!reusable);
    }
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }
}
