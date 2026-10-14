import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import type { Pool } from "pg";
import { DomainError } from "../../../contracts/src/common.js";
import {
  withTenant,
  type TenantTx,
} from "../../../db/src/tenant-transaction.js";

export type AbuseAction = "session" | "conversation" | "site" | "message";

export type AdmissionDecision = {
  allowed: boolean;
  reason:
    | "ok"
    | "session_ip"
    | "conversation_ip"
    | "conversation_visitor"
    | "site"
    | "message_burst"
    | "message_window";
  retry_after_seconds: number;
};

export type AdmissionInput = {
  workspaceId: string;
  attemptId: string;
  action: AbuseAction;
  siteId: string;
  visitorId?: string | null;
  sessionId?: string | null;
  origin?: string | null;
  /** Normalized server IP from the trusted-proxy helper. Never a header. */
  clientIp?: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASONS = new Set([
  "ok",
  "session_ip",
  "conversation_ip",
  "conversation_visitor",
  "site",
  "message_burst",
  "message_window",
]);

/**
 * Missing root hooks: canonical command idempotency must run before
 * checkAdmission. This attempt row dedupes the admission call only; it does
 * not prove a successful canonical replay. checkAdmission is its own
 * transaction and must run before quota mutation. A later domain or quota
 * denial may leave the allowance spent. A denied attempt is not stored, so
 * the same attempt id can pass after Retry-After. Origin is part of the
 * request hash. Root schedules abuse_admission_maintain(); this check does
 * not delete budgets. Trusted-proxy IP selection, email verification, and
 * origin proof stay outside this module.
 */
export class AbuseAdmission {
  constructor(
    private pool: Pool,
    private hashingKey: string,
  ) {
    if (hashingKey.length < 32) throw new DomainError(500, "ADMISSION_CONFIG");
  }

  async checkAdmission(input: AdmissionInput): Promise<AdmissionDecision> {
    return withTenant(this.pool, uuid(input.workspaceId), (tx) =>
      this.checkInTransaction(tx, input),
    );
  }

  async checkInTransaction(
    tx: TenantTx,
    input: AdmissionInput,
  ): Promise<AdmissionDecision> {
    if (tx.workspaceId !== uuid(input.workspaceId))
      throw new DomainError(403, "INVALID_ADMISSION");
    const attemptId = uuid(input.attemptId);
    const siteId = uuid(input.siteId);
    const action = input.action;
    if (
      action !== "session" &&
      action !== "conversation" &&
      action !== "site" &&
      action !== "message"
    ) {
      throw new DomainError(400, "INVALID_ADMISSION");
    }
    const visitorId = optionalUuid(input.visitorId);
    const sessionId = optionalUuid(input.sessionId);
    const origin = optionalOrigin(input.origin);
    const ipKey = this.bindIp(action, input.clientIp);
    if (action === "session" && (visitorId !== null || sessionId !== null))
      throw new DomainError(400, "INVALID_ADMISSION");
    if (action === "conversation" && (visitorId === null || sessionId !== null))
      throw new DomainError(400, "INVALID_ADMISSION");
    if (
      action === "site" &&
      (ipKey !== null || visitorId !== null || sessionId !== null)
    )
      throw new DomainError(400, "INVALID_ADMISSION");
    if (action === "message" && (sessionId === null || ipKey !== null))
      throw new DomainError(400, "INVALID_ADMISSION");
    const requestHash = createHmac("sha256", this.hashingKey)
      .update(
        [
          "admit",
          action,
          siteId,
          visitorId ?? "",
          sessionId ?? "",
          ipKey ?? "",
          origin ?? "",
        ].join("\0"),
      )
      .digest("hex");
    try {
      {
        const row = (
          await tx.query(
            "SELECT allowed, reason, retry_after_seconds FROM admit_public_action($1,$2,$3,$4,$5,$6,$7,$8)",
            [
              attemptId,
              requestHash,
              action,
              siteId,
              visitorId,
              sessionId,
              ipKey,
              origin,
            ],
          )
        ).rows[0];
        return decision(row);
      }
    } catch (error) {
      if (error instanceof DomainError) throw error;
      const message = error instanceof Error ? error.message : "";
      if (message === "binding")
        throw new DomainError(409, "ADMISSION_BINDING");
      if (message === "unavailable")
        throw new DomainError(404, "SITE_UNAVAILABLE");
      if (message === "invalid admission" || message === "tenant required")
        throw new DomainError(400, "INVALID_ADMISSION");
      throw error;
    }
  }

  private bindIp(
    action: AbuseAction,
    clientIp: string | null | undefined,
  ): string | null {
    if (action === "site" || action === "message") {
      if (clientIp != null) throw new DomainError(400, "INVALID_ADMISSION");
      return null;
    }
    if (clientIp == null || isIP(clientIp) === 0)
      throw new DomainError(400, "INVALID_CLIENT_IP");
    return createHmac("sha256", this.hashingKey)
      .update(`admission-ip\0${clientIp}`)
      .digest("hex");
  }
}

function uuid(value: string): string {
  if (!UUID.test(value)) throw new DomainError(400, "INVALID_ADMISSION");
  return value.toLowerCase();
}

function optionalUuid(value: string | null | undefined): string | null {
  if (value == null) return null;
  return uuid(value);
}

function optionalOrigin(value: string | null | undefined): string | null {
  if (value == null) return null;
  if (
    value.length === 0 ||
    value.length > 200 ||
    /\s/.test(value) ||
    [...value].some((character) => character.charCodeAt(0) < 32)
  ) {
    throw new DomainError(400, "INVALID_ADMISSION");
  }
  return value;
}

function decision(
  row:
    | { allowed?: unknown; reason?: unknown; retry_after_seconds?: unknown }
    | undefined,
): AdmissionDecision {
  const reason = typeof row?.reason === "string" ? row.reason : "";
  const retry =
    typeof row?.retry_after_seconds === "number"
      ? row.retry_after_seconds
      : Number.NaN;
  const allowed = row?.allowed === true;
  if (
    !REASONS.has(reason) ||
    !Number.isSafeInteger(retry) ||
    retry < 0 ||
    retry > 3600
  ) {
    throw new DomainError(500, "ADMISSION_RESULT");
  }
  if (allowed) {
    if (reason !== "ok" || retry !== 0)
      throw new DomainError(500, "ADMISSION_RESULT");
    return { allowed: true, reason: "ok", retry_after_seconds: 0 };
  }
  if (reason === "ok" || retry < 1)
    throw new DomainError(500, "ADMISSION_RESULT");
  return {
    allowed: false,
    reason: reason as AdmissionDecision["reason"],
    retry_after_seconds: retry,
  };
}
