import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { isIP } from "node:net";
import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import type { DomainProofPort } from "../ports/domain-proof.js";
import { memberTx } from "../workspaces/service.js";

const TXT_LABEL = "_opensitechat";
const FILE_PATH = "/.well-known/opensitechat-verification.txt";

export type DomainMethod = "dns" | "file";

export type IssuedDomainChallenge = {
  challengeId: string;
  siteId: string;
  originId: string;
  origin: string;
  method: DomainMethod;
  token: string;
  expiresAt: string;
  txtName: string | null;
  fileUrl: string | null;
};

export type VerifiedDomain = {
  challengeId: string;
  siteId: string;
  originId: string;
  verifiedAt: string;
};

type Snapshot = {
  challengeId: string;
  workspaceId: string;
  siteId: string;
  originId: string;
  origin: string;
  hostname: string;
  method: DomainMethod;
  tokenHash: string;
};

const SQL_CODES: Record<string, readonly [number, string]> = {
  CHALLENGE_USED: [409, "CHALLENGE_USED"],
  CHALLENGE_REPLACED: [409, "CHALLENGE_REPLACED"],
  CHALLENGE_EXPIRED: [409, "CHALLENGE_EXPIRED"],
  CHALLENGE_STALE: [409, "CHALLENGE_STALE"],
  NOT_FOUND: [404, "NOT_FOUND"],
  FORBIDDEN: [403, "FORBIDDEN"],
};

export class DomainChallengeService {
  constructor(
    private pool: Pool,
    private port: DomainProofPort,
    private config: { hashingKey: string },
  ) {
    if (config.hashingKey.length < 32)
      throw new DomainError(500, "DOMAIN_PROOF_CONFIG");
  }

  async issue(
    actor: Member,
    siteId: string,
    input: { origin: string; method: DomainMethod },
  ): Promise<IssuedDomainChallenge> {
    const site = uuid(siteId);
    const origin = publicHttpsOrigin(input.origin);
    if (input.method !== "dns" && input.method !== "file")
      throw new DomainError(400, "INVALID_ORIGIN");
    const challengeId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const tokenHash = mac(this.config.hashingKey, [
      actor.workspaceId,
      site,
      challengeId,
      origin.origin,
      token,
    ]);
    const issued = await memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        requireRole(current, "admin");
        const doc = await callRpc(
          tx,
          "SELECT public.domain_issue_challenge($1,$2,$3,$4,$5,$6,$7) AS doc",
          [
            site,
            origin.origin,
            input.method,
            challengeId,
            tokenHash,
            current.membershipId,
            current.userId,
          ],
        );
        return {
          challengeId,
          siteId: site,
          originId: text(doc.originId),
          origin: origin.origin,
          method: input.method,
          token,
          expiresAt: text(doc.expiresAt),
          txtName:
            input.method === "dns" ? `${TXT_LABEL}.${origin.hostname}` : null,
          fileUrl:
            input.method === "file" ? `${origin.origin}${FILE_PATH}` : null,
        };
      },
      true,
    );
    return issued;
  }

  async verify(
    actor: Member,
    challengeId: string,
    freshAuthorization?: () => Promise<Member>,
    siteId?: string,
  ): Promise<VerifiedDomain> {
    const id = uuid(challengeId);
    const snapshot = await memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        requireRole(current, "admin");
        const doc = await callRpc(
          tx,
          "SELECT public.domain_read_challenge($1,$2,$3) AS doc",
          [id, current.membershipId, current.userId],
        );
        return snapshotFrom(doc, tx.workspaceId);
      },
      true,
    );
    if (siteId !== undefined && snapshot.siteId !== uuid(siteId))
      throw new DomainError(404, "NOT_FOUND");
    const signal = AbortSignal.timeout(5_000);
    const proved =
      snapshot.method === "dns"
        ? await this.proveDns(snapshot, signal)
        : await this.proveFile(snapshot, signal);
    if (!proved) throw new DomainError(400, "PROOF_MISMATCH");
    if (freshAuthorization) {
      const fresh = await freshAuthorization();
      if (
        fresh.userId !== actor.userId ||
        fresh.workspaceId !== actor.workspaceId ||
        fresh.membershipId !== actor.membershipId
      )
        throw new DomainError(403, "FORBIDDEN");
      requireRole(fresh, "admin");
      actor = fresh;
    }

    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        requireRole(current, "admin");
        const doc = await callRpc(
          tx,
          "SELECT public.domain_confirm_challenge($1,$2,$3,$4) AS doc",
          [
            snapshot.challengeId,
            snapshot.tokenHash,
            current.membershipId,
            current.userId,
          ],
        );
        return {
          challengeId: text(doc.challengeId),
          siteId: text(doc.siteId),
          originId: text(doc.originId),
          verifiedAt: text(doc.verifiedAt),
        };
      },
      true,
    );
  }

  async revoke(
    actor: Member,
    siteId: string,
    origin: string,
  ): Promise<{ originId: string }> {
    const site = uuid(siteId);
    const parsed = publicHttpsOrigin(origin);
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        requireRole(current, "admin");
        const doc = await callRpc(
          tx,
          "SELECT public.domain_revoke_origin($1,$2,$3,$4) AS doc",
          [site, parsed.origin, current.membershipId, current.userId],
        );
        return { originId: text(doc.originId) };
      },
      true,
    );
  }

  private async proveDns(
    snapshot: Snapshot,
    signal: AbortSignal,
  ): Promise<boolean> {
    let values: string[] = [];
    try {
      values = await this.port.readTxt(
        `${TXT_LABEL}.${snapshot.hostname}`,
        signal,
      );
    } catch {
      throw new DomainError(400, "PROOF_UNAVAILABLE");
    }
    if (!Array.isArray(values) || values.length > 10) return false;
    let matched = false;
    for (const value of values) {
      matched =
        hmacCandidate(this.config.hashingKey, snapshot, value) || matched;
    }
    return matched;
  }

  private async proveFile(
    snapshot: Snapshot,
    signal: AbortSignal,
  ): Promise<boolean> {
    const fileUrl = `${snapshot.origin}${FILE_PATH}`;
    let result: { text: string; url: string };
    try {
      result = await this.port.readFile(fileUrl, snapshot.origin, signal);
    } catch {
      throw new DomainError(400, "PROOF_UNAVAILABLE");
    }
    if (result.url !== fileUrl) return false;
    return hmacCandidate(this.config.hashingKey, snapshot, result.text);
  }
}

async function callRpc(
  tx: {
    query: (
      sql: string,
      params: unknown[],
    ) => Promise<{ rows: Array<Record<string, unknown>> }>;
  },
  sql: string,
  params: unknown[],
): Promise<Record<string, unknown>> {
  try {
    const row = (await tx.query(sql, params)).rows[0];
    const doc = row?.doc;
    if (doc == null || typeof doc !== "object" || Array.isArray(doc)) {
      throw new DomainError(500, "DOMAIN_PROOF_RESULT");
    }
    return doc as Record<string, unknown>;
  } catch (error) {
    throw mapDb(error);
  }
}

function mapDb(error: unknown): unknown {
  if (error instanceof DomainError) return error;
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "P0001" &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    const mapped = SQL_CODES[error.message];
    if (mapped) return new DomainError(mapped[0], mapped[1]);
  }
  return error;
}

function snapshotFrom(
  doc: Record<string, unknown>,
  workspaceId: string,
): Snapshot {
  const origin = text(doc.origin);
  const parsed = publicHttpsOrigin(origin);
  const method =
    doc.method === "dns" || doc.method === "file" ? doc.method : null;
  const tokenHash = text(doc.tokenHash);
  if (
    method === null ||
    !/^[0-9a-f]{64}$/.test(tokenHash) ||
    text(doc.workspaceId) !== workspaceId
  ) {
    throw new DomainError(409, "CHALLENGE_STALE");
  }
  return {
    challengeId: text(doc.challengeId),
    workspaceId,
    siteId: text(doc.siteId),
    originId: text(doc.originId),
    origin,
    hostname: parsed.hostname,
    method,
    tokenHash,
  };
}

function hmacCandidate(
  key: string,
  snapshot: Snapshot,
  candidate: unknown,
): boolean {
  if (
    typeof candidate !== "string" ||
    candidate.length < 1 ||
    candidate.length > 128 ||
    !/^[\x21-\x7E]+$/.test(candidate)
  )
    return false;
  const actual = Buffer.from(
    mac(key, [
      snapshot.workspaceId,
      snapshot.siteId,
      snapshot.challengeId,
      snapshot.origin,
      candidate,
    ]),
    "hex",
  );
  const want = Buffer.from(snapshot.tokenHash, "hex");
  if (actual.length !== want.length) return false;
  return timingSafeEqual(actual, want);
}

function mac(key: string, parts: readonly string[]): string {
  return createHmac("sha256", key).update(parts.join("\0")).digest("hex");
}

function publicHttpsOrigin(raw: string): { origin: string; hostname: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new DomainError(400, "INVALID_ORIGIN");
  }
  const hostname = url.hostname.toLowerCase();
  const origin = `https://${hostname}`;
  if (
    raw !== origin ||
    url.origin !== origin ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new DomainError(400, "INVALID_ORIGIN");
  }
  if (
    hostname.length > 253 ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    isIP(hostname) !== 0 ||
    isNonPublicIp(hostname)
  ) {
    throw new DomainError(400, "INVALID_ORIGIN");
  }
  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
      hostname,
    )
  ) {
    throw new DomainError(400, "INVALID_ORIGIN");
  }
  return { origin, hostname };
}

function isNonPublicIp(hostname: string): boolean {
  const version = isIP(hostname);
  if (version === 0) return false;
  if (version === 4) {
    const [a, b] = hostname.split(".").map((part) => Number(part));
    if (a === 0 || a === 10 || a === 127 || (a !== undefined && a >= 224))
      return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true;
    return false;
  }
  const lower = hostname.toLowerCase();
  return (
    lower === "::1" ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("fe80:")
  );
}

function uuid(value: string): string {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  )
    throw new DomainError(400, "INVALID_ORIGIN");
  return value.toLowerCase();
}

function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0)
    throw new DomainError(500, "DOMAIN_PROOF_RESULT");
  return value;
}
