import type { Pool, PoolClient } from "pg";
import { DomainError } from "../../../../contracts/src/common.js";
import { withTenant } from "../../../../db/src/tenant-transaction.js";
import type {
  MigrationAuthorityPort,
  MigrationSourceBinding,
  MigrationSourceProof,
} from "../../../../domain/src/ports/migration-authority.js";
import type {
  TombstonePort,
  TombstoneRecord,
} from "../../../../domain/src/ports/tombstones.js";
import type { TransferGateIntent } from "../../../../domain/src/ports/transfer-gates.js";
import { canonicalGateIntent } from "./gate-codec.js";
import { FRESH_OWNER_SQL } from "./owner-session.js";
import type { ProjectTransferGateService } from "./gate-service.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const PRINCIPAL_RE = /^[\x21-\x7e]{1,256}$/;
const CURSOR_RE = /^(0|[1-9][0-9]{0,19})$/;
const UINT64_MAX = 18446744073709551615n;
const PROOF_SCALARS = [
  "retirementId",
  "sourceArtifactId",
  "archiveObjectId",
  "archiveHash",
  "targetWorkspaceId",
  "sourceWorkspaceId",
  "sourceOriginId",
  "sourceLedgerId",
  "requiredFrom",
  "snapshotAt",
  "sourceGateId",
] as const;

const FACTOR_LOCK = "hashtextextended('opensitechat.factor:' || $1, 0)";

export type TransferPrincipal = {
  readonly userId: string;
  readonly sessionId: string;
};

export type FinalizeLocalInput = {
  readonly workspaceId: string;
  readonly gateId: string;
  readonly artifactId: string;
  readonly archiveObjectId: string;
  readonly archiveHash: string;
  readonly targetWorkspaceId: string;
  readonly targetImportJobId: string;
};

type Head = { readonly cursor: string; readonly digest: string };

function fail(reason: string): never {
  throw new Error(`transfer-finalizer: ${reason}`);
}

function mfa(): never {
  throw new DomainError(403, "FRESH_MFA_REQUIRED");
}

function replay(): never {
  throw new DomainError(409, "REPLAY_REQUIRED");
}

function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

function assertUuid(value: unknown, reason: string): string {
  if (typeof value !== "string" || !isUuid(value)) fail(reason);
  return value;
}

function assertHash(value: unknown, reason: string): string {
  if (typeof value !== "string" || !HASH_RE.test(value)) fail(reason);
  return value;
}

function assertCursor(value: unknown): string {
  if (typeof value !== "string" || !CURSOR_RE.test(value)) fail("cursor");
  const parsed = BigInt(value);
  if (parsed > UINT64_MAX) fail("cursor");
  return value;
}

function cursorValue(value: string): bigint {
  return BigInt(assertCursor(value));
}

function assertBounded(value: unknown, reason: string): string {
  if (typeof value !== "string" || !PRINCIPAL_RE.test(value)) fail(reason);
  return value;
}

function asObject(value: unknown, reason: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    fail(reason);
  if (Object.getOwnPropertySymbols(value).length !== 0) fail(reason);
  return value as Record<string, unknown>;
}

function readHead(value: unknown, reason: string): Head {
  const raw = asObject(value, reason);
  const names = Object.getOwnPropertyNames(raw).sort();
  if (names.join(",") !== "cursor,digest") fail(reason);
  const cursorDesc = Object.getOwnPropertyDescriptor(raw, "cursor");
  const digestDesc = Object.getOwnPropertyDescriptor(raw, "digest");
  if (
    cursorDesc === undefined ||
    digestDesc === undefined ||
    cursorDesc.enumerable !== true ||
    digestDesc.enumerable !== true
  ) {
    fail(reason);
  }
  return {
    cursor: assertCursor(cursorDesc.value),
    digest: assertHash(digestDesc.value, reason),
  };
}

function sameHead(left: Head, right: Head): boolean {
  return (
    left.digest === right.digest &&
    cursorValue(left.cursor) === cursorValue(right.cursor)
  );
}

function jsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    fail("json");
  }
}

function readProof(value: unknown): MigrationSourceProof {
  const raw = asObject(value, "proof");
  const names = Object.getOwnPropertyNames(raw).sort();
  const expected = [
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
  ];
  if (names.join(",") !== expected.join(",")) fail("proof");
  const text = (key: string, max: number): string => {
    const current = raw[key];
    if (
      typeof current !== "string" ||
      current.length < 1 ||
      current.length > max
    )
      fail("proof");
    if (current.includes("\0")) fail("proof");
    return current;
  };
  const proof: MigrationSourceProof = {
    retirementId: assertUuid(raw.retirementId, "proof"),
    sourceArtifactId: assertUuid(raw.sourceArtifactId, "proof"),
    archiveObjectId: assertUuid(raw.archiveObjectId, "proof"),
    archiveHash: assertHash(raw.archiveHash, "proof"),
    targetWorkspaceId: assertUuid(raw.targetWorkspaceId, "proof"),
    sourceWorkspaceId: assertUuid(raw.sourceWorkspaceId, "proof"),
    sourceOriginId: assertUuid(raw.sourceOriginId, "proof"),
    sourceLedgerId: assertUuid(raw.sourceLedgerId, "proof"),
    requiredFrom: text("requiredFrom", 128),
    snapshotAt: text("snapshotAt", 128),
    snapshotHead: readHead(raw.snapshotHead, "snapshotHead"),
    through: readHead(raw.through, "through"),
    sourceGateId:
      raw.sourceGateId === null ? null : assertUuid(raw.sourceGateId, "proof"),
  };
  if (
    cursorValue(proof.snapshotHead.cursor) > cursorValue(proof.through.cursor)
  )
    fail("through");
  return proof;
}

/**
 * Local project-transfer finalizer.
 * The auth session keeps one factor advisory lock for the whole call.
 * Tenant transactions never cover journal or ledger IO.
 */
export class ProjectTransferFinalizer {
  constructor(
    protected readonly sourceJobs: Pool,
    protected readonly authPool: Pool,
    protected readonly gates: ProjectTransferGateService,
    protected readonly authority: MigrationAuthorityPort,
    protected readonly options: {
      readonly sourceJournal: TombstonePort;
      readonly targetJobs: Pool;
    },
  ) {}

  async finalizeLocal(
    principal: TransferPrincipal,
    input: FinalizeLocalInput,
  ): Promise<void> {
    this.assertRequest(principal, input);
    const client = await this.authPool.connect();
    let binding: MigrationSourceBinding | undefined;
    let locked = false;
    let reusable = false;
    let bodyError: unknown;
    try {
      await client.query("SET lock_timeout = '10s'");
      const lockResult = await client.query(
        `SELECT pg_advisory_lock(${FACTOR_LOCK})`,
        [principal.userId],
      );
      if (lockResult.rowCount !== 1) fail("lock");
      locked = true;

      const membershipId = await this.requireFreshOwner(
        client,
        principal,
        input.workspaceId,
      );
      binding = await this.authority.acquire({
        targetWorkspaceId: input.targetWorkspaceId,
        archiveHash: input.archiveHash,
        archiveObjectId: input.archiveObjectId,
      });
      const acquired = readProof(binding.proof);
      this.assertAcquiredProof(acquired, input);

      const activated = await this.loadActivatedAuthority(input);
      this.assertActivatedProof(acquired, activated);
      const cut = activated.through;
      await this.verifyCut(cut);
      await this.assertSourceCut(binding, acquired, cut);
      await binding.assertCurrent();

      const intent = await this.loadIntent(
        input,
        membershipId,
        principal.userId,
        acquired,
        acquired.through,
      );
      await this.verifyCut(intent.replay_through as Head);
      await this.assertSourceCut(
        binding,
        acquired,
        intent.replay_through as Head,
      );
      await binding.assertCurrent();

      const again = await this.requireFreshOwner(
        client,
        principal,
        input.workspaceId,
      );
      if (again !== membershipId) mfa();

      await this.gates.ledger.appendAndSync(intent);
      await this.gates.replay();
    } catch (err) {
      bodyError = err;
    } finally {
      try {
        if (binding !== undefined) await binding.close();
      } catch (err) {
        if (bodyError === undefined) bodyError = err;
      }
      if (locked) {
        try {
          const unlockResult = await client.query(
            `SELECT pg_advisory_unlock(${FACTOR_LOCK}) AS unlocked`,
            [principal.userId],
          );
          if (unlockResult.rows[0]?.unlocked !== true) fail("unlock");
          await client.query("RESET lock_timeout");
          reusable = true;
        } catch (err) {
          reusable = false;
          if (bodyError === undefined) bodyError = err;
        }
      }
      client.release(reusable ? undefined : true);
    }
    if (bodyError !== undefined) throw bodyError;
  }

  /** Authoritative current owner of the source workspace. Shared by a later remote finalizer. */
  protected async requireFreshOwner(
    client: PoolClient,
    principal: TransferPrincipal,
    workspaceId: string,
  ): Promise<string> {
    const result = await client.query(FRESH_OWNER_SQL, [
      principal.sessionId,
      principal.userId,
      workspaceId,
    ]);
    if (result.rowCount !== 1) mfa();
    const membershipId = result.rows[0]?.membership_id;
    if (typeof membershipId !== "string") mfa();
    const normalized = membershipId.toLowerCase();
    if (!isUuid(normalized)) mfa();
    return normalized;
  }

  private assertRequest(
    principal: TransferPrincipal,
    input: FinalizeLocalInput,
  ): void {
    if (
      principal === null ||
      typeof principal !== "object" ||
      Array.isArray(principal)
    ) {
      fail("principal");
    }
    assertBounded(principal.userId, "principal");
    assertBounded(principal.sessionId, "principal");
    if (input === null || typeof input !== "object" || Array.isArray(input))
      fail("input");
    assertUuid(input.workspaceId, "workspace");
    assertUuid(input.gateId, "gate");
    assertUuid(input.artifactId, "artifact");
    assertUuid(input.archiveObjectId, "object");
    assertHash(input.archiveHash, "hash");
    assertUuid(input.targetWorkspaceId, "target");
    assertUuid(input.targetImportJobId, "import");
    if (input.workspaceId === input.targetWorkspaceId) fail("workspaces");
  }

  private assertAcquiredProof(
    proof: MigrationSourceProof,
    input: FinalizeLocalInput,
  ): void {
    if (proof.sourceWorkspaceId !== input.workspaceId) fail("source");
    if (proof.targetWorkspaceId !== input.targetWorkspaceId) fail("target");
    if (
      proof.sourceGateId !== input.gateId ||
      proof.retirementId !== input.gateId
    ) {
      fail("gate");
    }
    if (proof.sourceArtifactId !== input.artifactId) fail("artifact");
    if (proof.archiveObjectId !== input.archiveObjectId) fail("object");
    if (proof.archiveHash !== input.archiveHash) fail("hash");
  }

  private assertActivatedProof(
    acquired: MigrationSourceProof,
    activated: MigrationSourceProof,
  ): void {
    for (const key of PROOF_SCALARS) {
      if (acquired[key] !== activated[key]) fail("authority");
    }
    if (!sameHead(acquired.snapshotHead, activated.snapshotHead))
      fail("snapshot");
    readHead(activated.through, "through");
  }

  private async loadActivatedAuthority(
    input: FinalizeLocalInput,
  ): Promise<MigrationSourceProof> {
    const receipt: unknown = await withTenant(
      this.options.targetJobs,
      input.targetWorkspaceId,
      async (tx) => {
        const result = await tx.query(
          "SELECT transfer_target_receipt($1,$2,$3,$4,$5,$6) AS receipt",
          [
            input.targetImportJobId,
            input.gateId,
            input.artifactId,
            input.archiveObjectId,
            input.archiveHash,
            input.workspaceId,
          ],
        );
        if (result.rowCount !== 1) fail("receipt");
        return result.rows[0]?.receipt;
      },
    );
    const raw = asObject(jsonValue(receipt), "receipt");
    const names = Object.getOwnPropertyNames(raw).sort();
    if (names.join(",") !== "authority,job_id") fail("receipt");
    if (raw.job_id !== input.targetImportJobId) fail("receipt");
    return readProof(jsonValue(raw.authority));
  }

  private async verifyCut(head: Head): Promise<void> {
    const verify = this.options.sourceJournal.verifyHead;
    if (typeof verify !== "function") fail("verifyHead");
    await verify.call(this.options.sourceJournal, {
      cursor: head.cursor,
      digest: head.digest,
    });
  }

  private async assertSourceCut(
    binding: MigrationSourceBinding,
    proof: MigrationSourceProof,
    through: Head,
  ): Promise<void> {
    const limit = cursorValue(through.cursor);
    for await (const record of binding.records()) {
      this.assertSourceRecord(record, proof);
      if (cursorValue(record.receipt.cursor) > limit) replay();
    }
  }

  private assertSourceRecord(
    record: TombstoneRecord,
    proof: MigrationSourceProof,
  ): void {
    const raw = asObject(record, "record");
    if (Object.getOwnPropertyNames(raw).sort().join(",") !== "intent,receipt")
      fail("record");
    const intent = asObject(raw.intent, "record");
    const receipt = asObject(raw.receipt, "record");
    if (intent.workspace_id !== proof.sourceWorkspaceId) fail("scope");
    if (intent.origin_id !== proof.sourceOriginId) fail("scope");
    if (receipt.ledger_id !== proof.sourceLedgerId) fail("ledger");
    assertCursor(receipt.cursor);
    assertHash(receipt.digest, "record");
    const subject = asObject(intent.subject, "record");
    if (subject.kind === "workspace") fail("source-deleted");
  }

  private async loadIntent(
    input: FinalizeLocalInput,
    membershipId: string,
    userId: string,
    proof: MigrationSourceProof,
    through: Head,
  ): Promise<TransferGateIntent> {
    const stored: unknown = await withTenant(
      this.sourceJobs,
      input.workspaceId,
      async (tx) => {
        const result = await tx.query(
          "SELECT transfer_finalize_context($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) AS intent",
          [
            input.gateId,
            input.artifactId,
            input.archiveObjectId,
            input.archiveHash,
            input.targetWorkspaceId,
            membershipId,
            userId,
            "local_verified",
            JSON.stringify({ cursor: through.cursor, digest: through.digest }),
          ],
        );
        if (result.rowCount !== 1) fail("intent");
        return result.rows[0]?.intent;
      },
    );
    return this.parseIntent(jsonValue(stored), input, proof, through);
  }

  private parseIntent(
    value: unknown,
    input: FinalizeLocalInput,
    proof: MigrationSourceProof,
    through: Head,
  ): TransferGateIntent {
    const raw = asObject(value, "intent");
    canonicalGateIntent(raw as unknown as TransferGateIntent);
    const head = readHead(raw.replay_through, "replay_through");
    if (cursorValue(head.cursor) > cursorValue(through.cursor)) replay();
    const intent: TransferGateIntent = {
      version: 1,
      id: assertUuid(raw.id, "intent"),
      origin_id: assertUuid(raw.origin_id, "intent"),
      workspace_id: assertUuid(raw.workspace_id, "intent"),
      target_workspace_id: assertUuid(raw.target_workspace_id, "intent"),
      gate_id: assertUuid(raw.gate_id, "intent"),
      requested_at:
        typeof raw.requested_at === "string"
          ? raw.requested_at
          : fail("intent"),
      action: "finalize",
      export_job_id: assertUuid(raw.export_job_id, "intent"),
      archive_object_id: assertUuid(raw.archive_object_id, "intent"),
      archive_hash: assertHash(raw.archive_hash, "intent"),
      confirmation: "local_verified",
      replay_through: { cursor: head.cursor, digest: head.digest },
    };
    if (
      raw.version !== 1 ||
      raw.action !== "finalize" ||
      raw.confirmation !== "local_verified" ||
      intent.origin_id !== proof.sourceOriginId
    ) {
      fail("intent");
    }
    if (
      intent.workspace_id !== input.workspaceId ||
      intent.target_workspace_id !== input.targetWorkspaceId ||
      intent.gate_id !== input.gateId ||
      intent.export_job_id !== input.artifactId ||
      intent.archive_object_id !== input.archiveObjectId ||
      intent.archive_hash !== input.archiveHash
    ) {
      fail("intent");
    }
    return intent;
  }
}
