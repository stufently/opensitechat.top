import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { Temporal } from "@js-temporal/polyfill";
import { DomainError } from "../../../../contracts/src/common.js";
import type {
  MigrationSourceBinding,
  MigrationSourceProof,
} from "../../../../domain/src/ports/migration-authority.js";
import type {
  TombstonePort,
  TombstoneRecord,
} from "../../../../domain/src/ports/tombstones.js";
import type { TransferGateIntent } from "../../../../domain/src/ports/transfer-gates.js";
import type { TransferPrincipal } from "./finalizer.js";
import { canonicalGateIntent } from "./gate-codec.js";
import { LocalProjectMigrationAuthority } from "./local-authority.js";
import { FreshTransferOwnerSessions } from "./owner-session.js";
import { withTenant } from "../../../../db/src/tenant-transaction.js";

export type TransferArtifactScope = {
  workspaceId: string;
  gateId: string;
  artifactId: string;
  archiveObjectId: string;
  archiveHash: string;
  targetWorkspaceId: string;
};

import type { ProjectTransferGateService } from "./gate-service.js";

export type TransferReadAuthorityOptions = {
  originId: string;
  ledgerId: string;
  requiredFrom: string;
  gateLedgerId: string;
  gateRequiredFrom: string;
  hashingKey: string;
};

type CredentialParts = {
  id: string;
  tokenHash: string;
};

type ResolvedCredential = {
  scope: TransferArtifactScope;
  expiresAt: string;
};

const PROOF_KEYS = [
  "archiveHash",
  "archiveObjectId",
  "requiredFrom",
  "retirementId",
  "snapshotAt",
  "snapshotHead",
  "sourceArtifactId",
  "sourceGateId",
  "sourceLedgerId",
  "sourceOriginId",
  "sourceWorkspaceId",
  "targetWorkspaceId",
  "through",
] as const;

const SCOPE_KEYS = [
  "archiveHash",
  "archiveObjectId",
  "artifactId",
  "gateId",
  "targetWorkspaceId",
  "workspaceId",
] as const;

const META_KEYS = [
  "archive_hash",
  "archive_object_id",
  "artifact_id",
  "expires_at",
  "gate_id",
  "target_workspace_id",
  "workspace_id",
] as const;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const CURSOR_RE = /^(0|[1-9][0-9]{0,19})$/;
const STAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{1,6})Z$/;
const CREDENTIAL_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.[A-Za-z0-9_-]{43}$/;
const MAX_U64 = 18446744073709551615n;
const MONTH_DAYS = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const HMAC_LABEL = "opensitechat.transfer.read.v1\0";

function invalidCredential(): DomainError {
  return new DomainError(401, "TRANSFER_CREDENTIAL_INVALID");
}

function replayRequired(): DomainError {
  return new DomainError(409, "REPLAY_REQUIRED");
}

function unavailable(): DomainError {
  return new DomainError(503, "TRANSFER_AUTHORITY_UNAVAILABLE");
}

function scopeRejected(): DomainError {
  return new DomainError(409, "TRANSFER_SCOPE_REJECTED");
}

function proofInvalid(): DomainError {
  return new DomainError(400, "TRANSFER_PROOF_INVALID");
}

function isLeap(year: number): boolean {
  if (year % 400 === 0) return true;
  if (year % 100 === 0) return false;
  return year % 4 === 0;
}

function isExactStamp(value: string): boolean {
  const match = STAMP_RE.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (!Number.isInteger(year) || year < 0 || year > 9999) return false;
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59)
    return false;
  let days = MONTH_DAYS[month];
  if (month === 2 && isLeap(year)) days = 29;
  if (days === undefined || day < 1 || day > days) return false;
  try {
    const instant = Temporal.Instant.from(value);
    return (
      Temporal.Instant.compare(
        instant,
        Temporal.Instant.from(instant.toString()),
      ) === 0
    );
  } catch {
    return false;
  }
}

function requireInstant(
  value: unknown,
  reject: () => DomainError,
): Temporal.Instant {
  if (typeof value !== "string" || !isExactStamp(value)) throw reject();
  return Temporal.Instant.from(value);
}

function requireUuid(value: unknown, reject: () => DomainError): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) throw reject();
  return value;
}

function requireHash(value: unknown, reject: () => DomainError): string {
  if (typeof value !== "string" || !HASH_RE.test(value)) throw reject();
  return value;
}

function requireCursor(value: unknown, reject: () => DomainError): string {
  if (typeof value !== "string" || !CURSOR_RE.test(value)) throw reject();
  if (BigInt(value) > MAX_U64) throw reject();
  return value;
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
  reject: () => DomainError,
): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    throw reject();
  const object = input as object;
  if (Object.getOwnPropertySymbols(object).length !== 0) throw reject();
  const names = Object.getOwnPropertyNames(object);
  if (names.length !== keys.length) throw reject();
  const present = new Set(names);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (!present.has(key)) throw reject();
    const desc = Object.getOwnPropertyDescriptor(object, key);
    if (
      desc === undefined ||
      desc.enumerable !== true ||
      !Object.hasOwn(desc, "value")
    ) {
      throw reject();
    }
    out[key] = desc.value;
  }
  return out;
}

function readHead(
  input: unknown,
  reject: () => DomainError,
): { cursor: string; digest: string } {
  const raw = readClosed(input, ["cursor", "digest"], reject);
  return {
    cursor: requireCursor(raw.cursor, reject),
    digest: requireHash(raw.digest, reject),
  };
}

function parseProof(
  input: unknown,
  reject: () => DomainError,
): MigrationSourceProof {
  const raw = readClosed(input, PROOF_KEYS, reject);
  const retirementId = requireUuid(raw.retirementId, reject);
  const sourceGateId = requireUuid(raw.sourceGateId, reject);
  if (sourceGateId !== retirementId) throw reject();
  const sourceWorkspaceId = requireUuid(raw.sourceWorkspaceId, reject);
  const targetWorkspaceId = requireUuid(raw.targetWorkspaceId, reject);
  if (sourceWorkspaceId === targetWorkspaceId) throw reject();
  const requiredFrom = requireInstant(raw.requiredFrom, reject);
  const snapshotAt = requireInstant(raw.snapshotAt, reject);
  if (Temporal.Instant.compare(requiredFrom, snapshotAt) > 0) throw reject();
  const snapshotHead = readHead(raw.snapshotHead, reject);
  const through = readHead(raw.through, reject);
  const order = cursorCmp(through.cursor, snapshotHead.cursor);
  if (order < 0) throw reject();
  if (order === 0 && through.digest !== snapshotHead.digest) throw reject();
  return {
    retirementId,
    sourceArtifactId: requireUuid(raw.sourceArtifactId, reject),
    archiveObjectId: requireUuid(raw.archiveObjectId, reject),
    archiveHash: requireHash(raw.archiveHash, reject),
    targetWorkspaceId,
    sourceWorkspaceId,
    sourceOriginId: requireUuid(raw.sourceOriginId, reject),
    sourceLedgerId: requireUuid(raw.sourceLedgerId, reject),
    requiredFrom: raw.requiredFrom as string,
    snapshotAt: raw.snapshotAt as string,
    snapshotHead,
    through,
    sourceGateId,
  };
}

export function parseTransferSourceProof(input: unknown): MigrationSourceProof {
  return parseProof(input, proofInvalid);
}

export function sameTransferProofExceptThrough(
  left: MigrationSourceProof,
  right: MigrationSourceProof,
): boolean {
  const a = parseTransferSourceProof(left);
  const b = parseTransferSourceProof(right);
  return (
    a.retirementId === b.retirementId &&
    a.sourceArtifactId === b.sourceArtifactId &&
    a.archiveObjectId === b.archiveObjectId &&
    a.archiveHash === b.archiveHash &&
    a.targetWorkspaceId === b.targetWorkspaceId &&
    a.sourceWorkspaceId === b.sourceWorkspaceId &&
    a.sourceOriginId === b.sourceOriginId &&
    a.sourceLedgerId === b.sourceLedgerId &&
    a.requiredFrom === b.requiredFrom &&
    a.snapshotAt === b.snapshotAt &&
    a.snapshotHead.cursor === b.snapshotHead.cursor &&
    a.snapshotHead.digest === b.snapshotHead.digest &&
    a.sourceGateId === b.sourceGateId
  );
}

function pgCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error))
    return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function parseScope(
  input: unknown,
  reject: () => DomainError,
): TransferArtifactScope {
  const raw = readClosed(input, SCOPE_KEYS, reject);
  const workspaceId = requireUuid(raw.workspaceId, reject);
  const targetWorkspaceId = requireUuid(raw.targetWorkspaceId, reject);
  if (workspaceId === targetWorkspaceId) throw reject();
  return {
    workspaceId,
    gateId: requireUuid(raw.gateId, reject),
    artifactId: requireUuid(raw.artifactId, reject),
    archiveObjectId: requireUuid(raw.archiveObjectId, reject),
    archiveHash: requireHash(raw.archiveHash, reject),
    targetWorkspaceId,
  };
}

function assertOwnRecord(
  record: TombstoneRecord,
  proof: MigrationSourceProof,
): void {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw replayRequired();
  }
  if (Object.getOwnPropertySymbols(record as object).length !== 0)
    throw replayRequired();
  const names = Object.getOwnPropertyNames(record as object);
  if (
    names.length !== 2 ||
    !names.includes("intent") ||
    !names.includes("receipt")
  ) {
    throw replayRequired();
  }
  const intent = (record as { intent?: unknown }).intent;
  const receipt = (record as { receipt?: unknown }).receipt;
  if (intent === null || typeof intent !== "object" || Array.isArray(intent))
    throw replayRequired();
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt))
    throw replayRequired();
  const workspaceId = Object.getOwnPropertyDescriptor(
    intent,
    "workspace_id",
  )?.value;
  const originId = Object.getOwnPropertyDescriptor(intent, "origin_id")?.value;
  const ledgerId = Object.getOwnPropertyDescriptor(receipt, "ledger_id")?.value;
  const cursor = Object.getOwnPropertyDescriptor(receipt, "cursor")?.value;
  const digest = Object.getOwnPropertyDescriptor(receipt, "digest")?.value;
  if (workspaceId !== proof.sourceWorkspaceId) throw replayRequired();
  if (originId !== proof.sourceOriginId) throw replayRequired();
  if (ledgerId !== proof.sourceLedgerId) throw replayRequired();
  requireCursor(cursor, replayRequired);
  requireHash(digest, replayRequired);
}

function publishProof(proof: MigrationSourceProof): MigrationSourceProof {
  return parseTransferSourceProof({
    retirementId: proof.retirementId,
    sourceArtifactId: proof.sourceArtifactId,
    archiveObjectId: proof.archiveObjectId,
    archiveHash: proof.archiveHash,
    targetWorkspaceId: proof.targetWorkspaceId,
    sourceWorkspaceId: proof.sourceWorkspaceId,
    sourceOriginId: proof.sourceOriginId,
    sourceLedgerId: proof.sourceLedgerId,
    requiredFrom: proof.requiredFrom,
    snapshotAt: proof.snapshotAt,
    snapshotHead: {
      cursor: proof.snapshotHead.cursor,
      digest: proof.snapshotHead.digest,
    },
    through: { cursor: proof.through.cursor, digest: proof.through.digest },
    sourceGateId: proof.sourceGateId,
  });
}

async function scanThrough(
  binding: MigrationSourceBinding,
  proof: MigrationSourceProof,
  throughCursor: string,
): Promise<void> {
  for await (const record of binding.records()) {
    assertOwnRecord(record, proof);
    if (cursorCmp(record.receipt.cursor, throughCursor) > 0)
      throw replayRequired();
  }
}

export class ProjectTransferReadAuthority {
  private readonly owners: FreshTransferOwnerSessions;

  constructor(
    private readonly jobs: Pool,
    auth: Pool,
    private readonly gates: ProjectTransferGateService,
    private readonly journal: TombstonePort,
    private readonly options: TransferReadAuthorityOptions,
  ) {
    this.owners = new FreshTransferOwnerSessions(auth);
    requireUuid(options.originId, unavailable);
    requireUuid(options.ledgerId, unavailable);
    requireUuid(options.gateLedgerId, unavailable);
    requireInstant(options.requiredFrom, unavailable);
    requireInstant(options.gateRequiredFrom, unavailable);
    if (
      typeof options.hashingKey !== "string" ||
      options.hashingKey.length === 0
    ) {
      throw new Error("transfer-authority: hashing key");
    }
    if (typeof this.journal.verifyHead !== "function") throw unavailable();
  }

  async issue(
    principal: TransferPrincipal,
    scopeInput: TransferArtifactScope,
  ): Promise<{ credential: string; expiresAt: string }> {
    const scope = parseScope(scopeInput, scopeRejected);
    return this.owners.active(principal, scope.workspaceId, async (owner) => {
      const binding = await this.readScopedBinding(scope);
      try {
        await binding.assertCurrent();
        await owner.recheck();
        const id = randomUUID();
        const secret = randomBytes(32).toString("base64url");
        const credential = `${id}.${secret}`;
        const tokenHash = this.hashCredential(credential);
        const stored = await withTenant(
          this.jobs,
          scope.workspaceId,
          async (client: PoolClient) => {
            const result = await client.query(
              "SELECT transfer_credential_issue($1, $2, $3, $4, $5, $6, $7, $8, $9) AS value",
              [
                scope.gateId,
                scope.artifactId,
                scope.archiveObjectId,
                scope.archiveHash,
                scope.targetWorkspaceId,
                owner.membershipId,
                principal.userId,
                id,
                tokenHash,
              ],
            );
            return result.rows[0]?.value;
          },
        );
        const issued = readClosed(stored, ["expires_at", "id"], unavailable);
        if (issued.id !== id) throw unavailable();
        requireInstant(issued.expires_at, unavailable);
        await owner.recheck();
        return { credential, expiresAt: issued.expires_at as string };
      } finally {
        await binding.close();
      }
    });
  }

  async revoke(
    principal: TransferPrincipal,
    input: { workspaceId: string; gateId: string },
  ): Promise<void> {
    const workspaceId = requireUuid(input?.workspaceId, scopeRejected);
    const gateId = requireUuid(input?.gateId, scopeRejected);
    await this.owners.active(principal, workspaceId, async (owner) => {
      await withTenant(this.jobs, workspaceId, async (client: PoolClient) => {
        await client.query("SELECT transfer_credential_revoke($1, $2, $3)", [
          gateId,
          owner.membershipId,
          principal.userId,
        ]);
      });
    });
  }

  async proof(credential: string): Promise<MigrationSourceProof> {
    const parts = this.parseCredential(credential);
    const resolved = await this.resolveCredential(parts);
    const binding = await this.readScopedBinding(resolved.scope);
    try {
      const actual = this.actualProof(binding.proof);
      this.assertProofMatchesScope(actual, resolved.scope);
      await binding.assertCurrent();
      const again = await this.resolveCredential(parts);
      if (
        again.scope.workspaceId !== resolved.scope.workspaceId ||
        again.scope.gateId !== resolved.scope.gateId ||
        again.scope.artifactId !== resolved.scope.artifactId ||
        again.scope.archiveObjectId !== resolved.scope.archiveObjectId ||
        again.scope.archiveHash !== resolved.scope.archiveHash ||
        again.scope.targetWorkspaceId !== resolved.scope.targetWorkspaceId
      ) {
        throw invalidCredential();
      }
      return publishProof(actual);
    } finally {
      await binding.close();
    }
  }

  async assertCurrent(credential: string, submitted: unknown): Promise<void> {
    const submittedProof = parseTransferSourceProof(submitted);
    const parts = this.parseCredential(credential);
    const resolved = await this.resolveCredential(parts);
    if (!this.submittedMatchesScope(submittedProof, resolved.scope))
      throw replayRequired();
    const binding = await this.readScopedBinding(resolved.scope);
    try {
      await this.assertCut(binding, submittedProof, parts);
    } finally {
      await binding.close();
    }
  }

  async *records(
    credential: string,
    submitted: unknown,
  ): AsyncIterable<TombstoneRecord> {
    const submittedProof = parseTransferSourceProof(submitted);
    const parts = this.parseCredential(credential);
    const resolved = await this.resolveCredential(parts);
    if (!this.submittedMatchesScope(submittedProof, resolved.scope))
      throw replayRequired();
    const binding = await this.readScopedBinding(resolved.scope);
    try {
      const actual = await this.assertCut(binding, submittedProof, parts);
      for await (const record of binding.records()) {
        assertOwnRecord(record, actual);
        if (
          cursorCmp(record.receipt.cursor, submittedProof.through.cursor) > 0
        ) {
          throw replayRequired();
        }
        yield record;
      }
      await binding.assertCurrent();
      await this.resolveCredential(parts);
    } finally {
      await binding.close();
    }
  }

  async attestTargetImported(
    principal: TransferPrincipal,
    input: TransferArtifactScope & {
      replayedThrough: { cursor: string; digest: string };
    },
  ): Promise<void> {
    const raw = readClosed(
      input,
      [...SCOPE_KEYS, "replayedThrough"],
      scopeRejected,
    );
    const scope = parseScope(
      {
        workspaceId: raw.workspaceId,
        gateId: raw.gateId,
        artifactId: raw.artifactId,
        archiveObjectId: raw.archiveObjectId,
        archiveHash: raw.archiveHash,
        targetWorkspaceId: raw.targetWorkspaceId,
      },
      scopeRejected,
    );
    const cut = readHead(raw.replayedThrough, replayRequired);
    await this.owners.active(principal, scope.workspaceId, async (owner) => {
      const binding = await this.readScopedBinding(scope);
      try {
        const actual = this.actualProof(binding.proof);
        this.assertProofMatchesScope(actual, scope);
        await this.journal.verifyHead!({
          cursor: cut.cursor,
          digest: cut.digest,
        });
        if (cursorCmp(cut.cursor, actual.through.cursor) > 0)
          throw replayRequired();
        if (cursorCmp(cut.cursor, actual.snapshotHead.cursor) < 0)
          throw replayRequired();
        await scanThrough(binding, actual, cut.cursor);
        await binding.assertCurrent();
        await owner.recheck();
        const stored = await withTenant(
          this.jobs,
          scope.workspaceId,
          async (client: PoolClient) => {
            const result = await client.query(
              "SELECT transfer_finalize_context($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb) AS intent",
              [
                scope.gateId,
                scope.artifactId,
                scope.archiveObjectId,
                scope.archiveHash,
                scope.targetWorkspaceId,
                owner.membershipId,
                principal.userId,
                "owner_attested_remote",
                JSON.stringify(cut),
              ],
            );
            return result.rows[0]?.intent;
          },
        );
        let intent: TransferGateIntent;
        try {
          intent = JSON.parse(
            canonicalGateIntent(stored as TransferGateIntent),
          ) as TransferGateIntent;
        } catch (error) {
          if (error instanceof DomainError) throw error;
          throw replayRequired();
        }
        this.assertFinalizeIntent(intent, scope, cut);
        await this.journal.verifyHead!({
          cursor: intent.replay_through!.cursor,
          digest: intent.replay_through!.digest,
        });
        await scanThrough(binding, actual, intent.replay_through!.cursor);
        await owner.recheck();
        await binding.assertCurrent();
        await this.gates.ledger.appendAndSync(intent);
        await this.gates.replay();
      } finally {
        await binding.close();
      }
    });
  }

  private hashCredential(credential: string): string {
    return createHmac("sha256", this.options.hashingKey)
      .update(HMAC_LABEL)
      .update(credential)
      .digest("hex");
  }

  private parseCredential(credential: string): CredentialParts {
    if (typeof credential !== "string") throw invalidCredential();
    const match = CREDENTIAL_RE.exec(credential);
    if (match === null || match[1] === undefined) throw invalidCredential();
    return { id: match[1], tokenHash: this.hashCredential(credential) };
  }

  private async resolveCredential(
    parts: CredentialParts,
  ): Promise<ResolvedCredential> {
    let value: unknown;
    try {
      const result = await this.jobs.query(
        "SELECT transfer_credential_resolve($1, $2) AS value",
        [parts.id, parts.tokenHash],
      );
      if (result.rowCount !== 1) throw invalidCredential();
      value = result.rows[0]?.value;
    } catch (error) {
      if (error instanceof DomainError) throw error;
      if (pgCode(error) === "42501") throw invalidCredential();
      throw error;
    }
    const meta = readClosed(value, META_KEYS, invalidCredential);
    const expiresAt = requireInstant(meta.expires_at, invalidCredential);
    if (Temporal.Instant.compare(expiresAt, Temporal.Now.instant()) <= 0) {
      throw invalidCredential();
    }
    const scope = parseScope(
      {
        workspaceId: meta.workspace_id,
        gateId: meta.gate_id,
        artifactId: meta.artifact_id,
        archiveObjectId: meta.archive_object_id,
        archiveHash: meta.archive_hash,
        targetWorkspaceId: meta.target_workspace_id,
      },
      invalidCredential,
    );
    return { scope, expiresAt: meta.expires_at as string };
  }

  private providerFor(
    scope: TransferArtifactScope,
  ): LocalProjectMigrationAuthority {
    return new LocalProjectMigrationAuthority(
      this.jobs,
      this.journal,
      this.gates.ledger,
      {
        sourceWorkspaceId: scope.workspaceId,
        targetWorkspaceId: scope.targetWorkspaceId,
        gateId: scope.gateId,
        artifactId: scope.artifactId,
        originId: this.options.originId,
        ledgerId: this.options.ledgerId,
        requiredFrom: this.options.requiredFrom,
        gateLedgerId: this.options.gateLedgerId,
        gateRequiredFrom: this.options.gateRequiredFrom,
      },
    );
  }

  private async readScopedBinding(
    scope: TransferArtifactScope,
  ): Promise<MigrationSourceBinding> {
    const authority = this.providerFor(scope);
    let binding: MigrationSourceBinding | undefined;
    try {
      binding = await authority.acquire({
        targetWorkspaceId: scope.targetWorkspaceId,
        archiveHash: scope.archiveHash,
        archiveObjectId: scope.archiveObjectId,
      });
      const actual = this.actualProof(binding.proof);
      this.assertProofMatchesScope(actual, scope);
      return binding;
    } catch (error) {
      if (binding !== undefined) {
        try {
          await binding.close();
        } catch {
          /* preserve the acquire/validation failure */
        }
      }
      throw error;
    }
  }

  private actualProof(input: unknown): MigrationSourceProof {
    try {
      return parseProof(input, unavailable);
    } catch (error) {
      if (
        error instanceof DomainError &&
        error.code === "TRANSFER_AUTHORITY_UNAVAILABLE"
      )
        throw error;
      throw unavailable();
    }
  }

  private assertProofMatchesScope(
    proof: MigrationSourceProof,
    scope: TransferArtifactScope,
  ): void {
    if (
      proof.sourceWorkspaceId !== scope.workspaceId ||
      proof.targetWorkspaceId !== scope.targetWorkspaceId ||
      proof.sourceGateId !== scope.gateId ||
      proof.retirementId !== scope.gateId ||
      proof.sourceArtifactId !== scope.artifactId ||
      proof.archiveObjectId !== scope.archiveObjectId ||
      proof.archiveHash !== scope.archiveHash ||
      proof.sourceOriginId !== this.options.originId ||
      proof.sourceLedgerId !== this.options.ledgerId ||
      Temporal.Instant.compare(
        proof.requiredFrom,
        this.options.requiredFrom,
      ) !== 0
    ) {
      throw scopeRejected();
    }
  }

  private submittedMatchesScope(
    proof: MigrationSourceProof,
    scope: TransferArtifactScope,
  ): boolean {
    return (
      proof.sourceWorkspaceId === scope.workspaceId &&
      proof.targetWorkspaceId === scope.targetWorkspaceId &&
      proof.sourceGateId === scope.gateId &&
      proof.retirementId === scope.gateId &&
      proof.sourceArtifactId === scope.artifactId &&
      proof.archiveObjectId === scope.archiveObjectId &&
      proof.archiveHash === scope.archiveHash &&
      proof.sourceOriginId === this.options.originId &&
      proof.sourceLedgerId === this.options.ledgerId &&
      Temporal.Instant.compare(
        proof.requiredFrom,
        this.options.requiredFrom,
      ) === 0
    );
  }

  private async assertCut(
    binding: MigrationSourceBinding,
    submitted: MigrationSourceProof,
    parts: CredentialParts,
  ): Promise<MigrationSourceProof> {
    const actual = this.actualProof(binding.proof);
    if (!sameTransferProofExceptThrough(actual, submitted))
      throw replayRequired();
    if (cursorCmp(submitted.through.cursor, actual.through.cursor) > 0)
      throw replayRequired();
    if (
      submitted.through.cursor === actual.through.cursor &&
      submitted.through.digest !== actual.through.digest
    ) {
      throw replayRequired();
    }
    await this.journal.verifyHead!({
      cursor: submitted.through.cursor,
      digest: submitted.through.digest,
    });
    await scanThrough(binding, actual, submitted.through.cursor);
    await binding.assertCurrent();
    await this.resolveCredential(parts);
    return actual;
  }

  private assertFinalizeIntent(
    intent: TransferGateIntent,
    scope: TransferArtifactScope,
    cut: { cursor: string; digest: string },
  ): void {
    const stored = intent.replay_through;
    if (
      intent.version !== 1 ||
      intent.action !== "finalize" ||
      intent.confirmation !== "owner_attested_remote" ||
      intent.origin_id !== this.options.originId ||
      intent.workspace_id !== scope.workspaceId ||
      intent.target_workspace_id !== scope.targetWorkspaceId ||
      intent.gate_id !== scope.gateId ||
      intent.export_job_id !== scope.artifactId ||
      intent.archive_object_id !== scope.archiveObjectId ||
      intent.archive_hash !== scope.archiveHash ||
      stored === undefined ||
      cursorCmp(stored.cursor, cut.cursor) > 0
    ) {
      throw replayRequired();
    }
  }
}
