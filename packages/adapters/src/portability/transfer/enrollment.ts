import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { DomainError } from "../../../../contracts/src/common.js";
import {
  openIdentitySecret,
  sealIdentitySecret,
} from "../../../../domain/src/identity/assertions.js";
import type {
  MigrationAuthorityPort,
  MigrationSourceProof,
} from "../../../../domain/src/ports/migration-authority.js";
import { withTenant } from "../../../../db/src/tenant-transaction.js";
import type { TransferPrincipal } from "./finalizer.js";
import { FreshTransferOwnerSessions } from "./owner-session.js";
import {
  confirmTransferCurrent,
  fetchTransferProof,
  freezeTransferProof,
  RemoteProjectMigrationAuthority,
} from "./remote-authority.js";
import { normalizeTransferOrigin, SafeTransferHttps } from "./safe-https.js";
import {
  parseTransferSourceProof,
  sameTransferProofExceptThrough,
} from "./read-authority.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CREDENTIAL_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/;
const CONFIG_KEYS = ["credentialCiphertext", "proof", "sourceUrl"] as const;
const AAD_PREFIX = "opensitechat.transfer.enrollment.v1:";

type StoredConfig = {
  readonly sourceUrl: string;
  readonly credentialCiphertext: string;
  readonly proof: MigrationSourceProof;
};

function denied(): DomainError {
  return new DomainError(403, "TRANSFER_ENROLLMENT_DENIED");
}

function unavailable(): DomainError {
  return new DomainError(503, "TRANSFER_AUTHORITY_UNAVAILABLE");
}

function invalidRequest(): DomainError {
  return new DomainError(400, "TRANSFER_REQUEST_INVALID");
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function safeDomainError(error: unknown): error is DomainError {
  return (
    error instanceof DomainError &&
    Number.isInteger(error.status) &&
    error.status >= 400 &&
    error.status <= 599 &&
    typeof error.code === "string" &&
    /^[A-Z0-9_]{1,64}$/.test(error.code)
  );
}

function sanitize(error: unknown): DomainError {
  if (safeDomainError(error)) return error;
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  if (code === "42501") return denied();
  return unavailable();
}

function aad(workspaceId: string, id: string): string {
  return `${AAD_PREFIX}${workspaceId}:${id}`;
}

function cursorCmp(left: string, right: string): number {
  const a = BigInt(left);
  const b = BigInt(right);
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function readClosed(
  input: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    throw unavailable();
  const object = input as object;
  const prototype = Object.getPrototypeOf(object);
  if (prototype !== Object.prototype && prototype !== null) throw unavailable();
  if (Object.getOwnPropertySymbols(object).length !== 0) throw unavailable();
  const names = Object.getOwnPropertyNames(object);
  if (names.length !== keys.length) throw unavailable();
  const present = new Set(names);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (!present.has(key)) throw unavailable();
    const desc = Object.getOwnPropertyDescriptor(object, key);
    if (
      desc === undefined ||
      desc.enumerable !== true ||
      !Object.hasOwn(desc, "value")
    ) {
      throw unavailable();
    }
    out[key] = desc.value;
  }
  return out;
}

function proofDocument(proof: MigrationSourceProof): MigrationSourceProof {
  const frozen = freezeTransferProof(proof);
  return {
    retirementId: frozen.retirementId,
    sourceArtifactId: frozen.sourceArtifactId,
    archiveObjectId: frozen.archiveObjectId,
    archiveHash: frozen.archiveHash,
    targetWorkspaceId: frozen.targetWorkspaceId,
    sourceWorkspaceId: frozen.sourceWorkspaceId,
    sourceOriginId: frozen.sourceOriginId,
    sourceLedgerId: frozen.sourceLedgerId,
    requiredFrom: frozen.requiredFrom,
    snapshotAt: frozen.snapshotAt,
    snapshotHead: {
      cursor: frozen.snapshotHead.cursor,
      digest: frozen.snapshotHead.digest,
    },
    through: { cursor: frozen.through.cursor, digest: frozen.through.digest },
    sourceGateId: frozen.sourceGateId,
  };
}

function parseStoredConfig(raw: unknown, workspaceId: string): StoredConfig {
  const config = readClosed(raw, CONFIG_KEYS);
  if (
    typeof config.sourceUrl !== "string" ||
    typeof config.credentialCiphertext !== "string"
  ) {
    throw unavailable();
  }
  if (
    config.credentialCiphertext.length < 1 ||
    config.credentialCiphertext.length > 8192
  ) {
    throw unavailable();
  }
  let sourceUrl: string;
  try {
    sourceUrl = normalizeTransferOrigin(config.sourceUrl);
  } catch {
    throw unavailable();
  }
  if (sourceUrl !== config.sourceUrl) throw unavailable();
  let proof: MigrationSourceProof;
  try {
    proof = parseTransferSourceProof(config.proof);
  } catch {
    throw unavailable();
  }
  if (
    proof.targetWorkspaceId !== workspaceId ||
    proof.sourceWorkspaceId === workspaceId
  ) {
    throw unavailable();
  }
  return {
    sourceUrl,
    credentialCiphertext: config.credentialCiphertext,
    proof: proofDocument(proof),
  };
}

function assertCompatible(
  stored: MigrationSourceProof,
  fresh: MigrationSourceProof,
): void {
  if (!sameTransferProofExceptThrough(stored, fresh)) throw denied();
  const order = cursorCmp(fresh.through.cursor, stored.through.cursor);
  if (order < 0) throw denied();
  if (order === 0 && fresh.through.digest !== stored.through.digest)
    throw denied();
}

function configJson(config: StoredConfig): string {
  return JSON.stringify({
    sourceUrl: config.sourceUrl,
    credentialCiphertext: config.credentialCiphertext,
    proof: proofDocument(config.proof),
  });
}

export class RemoteTransferEnrollmentService {
  readonly #tenants: Pool;
  readonly #jobs: Pool;
  readonly #owners: FreshTransferOwnerSessions;
  readonly #masterKey: string;
  readonly #https: SafeTransferHttps;

  constructor(
    tenants: Pool,
    jobs: Pool,
    auth: Pool,
    options: { masterKey: string; https?: SafeTransferHttps },
  ) {
    if (
      typeof options?.masterKey !== "string" ||
      options.masterKey.length === 0
    )
      throw unavailable();
    this.#tenants = tenants;
    this.#jobs = jobs;
    this.#owners = new FreshTransferOwnerSessions(auth);
    this.#masterKey = options.masterKey;
    this.#https = options.https ?? new SafeTransferHttps();
  }

  async enroll(
    principal: TransferPrincipal,
    input: {
      workspaceId: string;
      sourceUrl: string;
      credential: string;
      enrollmentId?: string;
    },
  ): Promise<{ id: string; proof: MigrationSourceProof }> {
    if (!isUuid(input?.workspaceId)) throw denied();
    if (
      typeof input.credential !== "string" ||
      !CREDENTIAL_RE.test(input.credential)
    ) {
      throw invalidRequest();
    }
    let sourceUrl: string;
    try {
      sourceUrl = normalizeTransferOrigin(input.sourceUrl);
    } catch (error) {
      if (safeDomainError(error)) throw error;
      throw invalidRequest();
    }
    if (input.enrollmentId !== undefined && !isUuid(input.enrollmentId))
      throw denied();
    const authorize =
      input.enrollmentId === undefined
        ? this.#owners.active.bind(this.#owners)
        : this.#owners.enrollmentRenewal.bind(this.#owners);
    return authorize(principal, input.workspaceId, async (owner) => {
      const existing =
        input.enrollmentId === undefined
          ? undefined
          : await this.#read(input.workspaceId, input.enrollmentId);
      if (existing !== undefined && existing.sourceUrl !== sourceUrl)
        throw denied();
      const fresh = await fetchTransferProof(
        this.#https,
        sourceUrl,
        input.credential,
      );
      if (
        fresh.targetWorkspaceId !== input.workspaceId ||
        fresh.sourceWorkspaceId === input.workspaceId
      ) {
        throw denied();
      }
      if (existing !== undefined) assertCompatible(existing.proof, fresh);
      await confirmTransferCurrent(
        this.#https,
        sourceUrl,
        input.credential,
        fresh,
      );
      await owner.recheck();
      const id = existing === undefined ? randomUUID() : input.enrollmentId!;
      const proof =
        existing === undefined ? proofDocument(fresh) : existing.proof;
      let credentialCiphertext: string;
      try {
        credentialCiphertext = sealIdentitySecret(
          input.credential,
          this.#masterKey,
          aad(input.workspaceId, id),
        );
      } catch {
        throw unavailable();
      }
      const config: StoredConfig = { sourceUrl, credentialCiphertext, proof };
      try {
        await withTenant(
          this.#tenants,
          input.workspaceId,
          async (tx: PoolClient) => {
            await tx.query(
              "SELECT transfer_enrollment_store($1, $2, $3, $4::jsonb)",
              [id, owner.membershipId, principal.userId, configJson(config)],
            );
          },
        );
      } catch (error) {
        throw sanitize(error);
      }
      return { id, proof: proofDocument(proof) };
    });
  }

  async authorityFor(
    workspaceId: string,
    id: string,
  ): Promise<MigrationAuthorityPort> {
    if (!isUuid(workspaceId) || !isUuid(id)) throw denied();
    const stored = await this.#read(workspaceId, id);
    let credential: string;
    try {
      credential = openIdentitySecret(
        stored.credentialCiphertext,
        this.#masterKey,
        aad(workspaceId, id),
      );
    } catch {
      throw unavailable();
    }
    if (!CREDENTIAL_RE.test(credential)) throw unavailable();
    try {
      return new RemoteProjectMigrationAuthority(this.#https, {
        sourceUrl: stored.sourceUrl,
        credential,
        proof: stored.proof,
      });
    } catch (error) {
      throw sanitize(error);
    }
  }

  async remove(
    principal: TransferPrincipal,
    input: { workspaceId: string; enrollmentId: string },
  ): Promise<void> {
    if (!isUuid(input?.workspaceId) || !isUuid(input.enrollmentId))
      throw denied();
    await this.#owners.active(principal, input.workspaceId, async (owner) => {
      await owner.recheck();
      try {
        await withTenant(
          this.#tenants,
          input.workspaceId,
          async (tx: PoolClient) => {
            await tx.query("SELECT transfer_enrollment_remove($1, $2, $3)", [
              input.enrollmentId,
              owner.membershipId,
              principal.userId,
            ]);
          },
        );
      } catch (error) {
        throw sanitize(error);
      }
    });
  }

  async #read(workspaceId: string, id: string): Promise<StoredConfig> {
    let raw: unknown;
    try {
      raw = await withTenant(
        this.#jobs,
        workspaceId,
        async (tx: PoolClient) => {
          const result = await tx.query(
            "SELECT transfer_enrollment_read($1) AS config",
            [id],
          );
          return result.rows[0]?.config;
        },
      );
    } catch (error) {
      throw sanitize(error);
    }
    try {
      return parseStoredConfig(raw, workspaceId);
    } catch (error) {
      throw sanitize(error);
    }
  }
}
