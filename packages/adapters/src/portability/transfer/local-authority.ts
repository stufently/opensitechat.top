import { createHash, type Hash } from "node:crypto";
import type { Pool } from "pg";
import { withTenant } from "../../../../db/src/tenant-transaction.js";
import type {
  MigrationAuthorityPort,
  MigrationAuthorityRequest,
  MigrationSourceBinding,
  MigrationSourceProof,
} from "../../../../domain/src/ports/migration-authority.js";
import type {
  TombstoneCoverage,
  TombstonePort,
  TombstoneRecord,
} from "../../../../domain/src/ports/tombstones.js";
import type {
  TransferGateCoverage,
  TransferGateLedgerPort,
  TransferGateRecord,
} from "../../../../domain/src/ports/transfer-gates.js";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const UINT = /^(0|[1-9][0-9]*)$/;
const INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;
const EXACT_US = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;
const UINT64_MAX = 18446744073709551615n;
const PROOF_FIELDS = [
  "artifact_id",
  "archive_object_id",
  "archive_hash",
  "archive_bytes",
  "workspace_id",
  "target_workspace_id",
  "source_gate_id",
  "source_origin_id",
  "source_ledger_id",
  "required_from",
  "snapshot_at",
  "through_cursor",
  "through_digest",
  "gate_evidence_ledger_id",
  "bind_cursor",
  "bind_digest",
] as const;

type Failure = "LOCAL_AUTHORITY_UNAVAILABLE" | "SOURCE_HISTORY_CHANGED";

export interface LocalProjectMigrationEnrollment {
  readonly sourceWorkspaceId: string;
  readonly targetWorkspaceId: string;
  readonly gateId: string;
  readonly artifactId: string;
  readonly originId: string;
  readonly ledgerId: string;
  readonly requiredFrom: string;
  readonly gateLedgerId: string;
  readonly gateRequiredFrom: string;
}

type ProofPins = {
  readonly [K in (typeof PROOF_FIELDS)[number]]: string;
};

type RequestPins = {
  readonly targetWorkspaceId: string;
  readonly archiveHash: string;
  readonly archiveObjectId: string;
  readonly signal?: AbortSignal;
};

function fail(code: Failure): never {
  const error = new Error(code) as Error & { code: Failure };
  error.name = code;
  error.code = code;
  throw error;
}

function rethrow(error: unknown, fallback: Failure): never {
  if (
    error instanceof Error &&
    (error.message === "LOCAL_AUTHORITY_UNAVAILABLE" ||
      error.message === "SOURCE_HISTORY_CHANGED")
  ) {
    throw error;
  }
  fail(fallback);
}

function aborted(signal: AbortSignal | undefined, code: Failure): void {
  if (signal?.aborted) fail(code);
}

function uuid(value: unknown, code: Failure): string {
  if (typeof value !== "string" || !UUID.test(value)) fail(code);
  return value;
}

function digest(value: unknown, code: Failure): string {
  if (typeof value !== "string" || !DIGEST.test(value)) fail(code);
  return value;
}

function uint64(value: unknown, code: Failure): bigint {
  if (typeof value !== "string" || !UINT.test(value)) fail(code);
  const parsed = BigInt(value);
  if (parsed > UINT64_MAX) fail(code);
  return parsed;
}

function instantMicros(value: string, code: Failure): bigint {
  const match = INSTANT.exec(value);
  if (!match) fail(code);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = (match[7] ?? "").padEnd(6, "0");
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    fail(code);
  }
  const lengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const maxDay = month === 2 && leap ? 29 : lengths[month - 1];
  if (maxDay === undefined || day < 1 || day > maxDay) fail(code);
  const back = new Date(0);
  back.setUTCFullYear(year, month - 1, day);
  back.setUTCHours(hour, minute, second, 0);
  const utc = back.getTime();
  if (
    back.getUTCFullYear() !== year ||
    back.getUTCMonth() !== month - 1 ||
    back.getUTCDate() !== day ||
    back.getUTCHours() !== hour ||
    back.getUTCMinutes() !== minute ||
    back.getUTCSeconds() !== second
  ) {
    fail(code);
  }
  return BigInt(utc) * 1000n + BigInt(fraction);
}

function notAfterNow(micros: bigint, code: Failure): void {
  if (micros / 1000n > BigInt(Date.now())) fail(code);
}

function sameInstant(left: string, right: string, code: Failure): void {
  if (instantMicros(left, code) !== instantMicros(right, code)) fail(code);
}

function text(value: unknown, code: Failure): string {
  if (typeof value !== "string") fail(code);
  return value;
}

function enrollmentOf(
  value: LocalProjectMigrationEnrollment,
): LocalProjectMigrationEnrollment {
  const code: Failure = "LOCAL_AUTHORITY_UNAVAILABLE";
  if (value === null || typeof value !== "object") fail(code);
  const keys = [
    "sourceWorkspaceId",
    "targetWorkspaceId",
    "gateId",
    "artifactId",
    "originId",
    "ledgerId",
    "requiredFrom",
    "gateLedgerId",
    "gateRequiredFrom",
  ] as const;
  const record = value as unknown as Record<string, unknown>;
  if (
    Object.keys(record).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(record, key))
  ) {
    fail(code);
  }
  const sourceWorkspaceId = uuid(record.sourceWorkspaceId, code);
  const targetWorkspaceId = uuid(record.targetWorkspaceId, code);
  const gateId = uuid(record.gateId, code);
  const artifactId = uuid(record.artifactId, code);
  const originId = uuid(record.originId, code);
  const ledgerId = uuid(record.ledgerId, code);
  const gateLedgerId = uuid(record.gateLedgerId, code);
  if (
    sourceWorkspaceId === targetWorkspaceId ||
    ledgerId === gateLedgerId ||
    typeof record.requiredFrom !== "string" ||
    typeof record.gateRequiredFrom !== "string"
  ) {
    fail(code);
  }
  instantMicros(record.requiredFrom, code);
  instantMicros(record.gateRequiredFrom, code);
  return {
    sourceWorkspaceId,
    targetWorkspaceId,
    gateId,
    artifactId,
    originId,
    ledgerId,
    requiredFrom: record.requiredFrom,
    gateLedgerId,
    gateRequiredFrom: record.gateRequiredFrom,
  };
}

function requestOf(
  input: MigrationAuthorityRequest,
  enrolledTarget: string,
): RequestPins {
  const code: Failure = "LOCAL_AUTHORITY_UNAVAILABLE";
  if (input === null || typeof input !== "object") fail(code);
  const targetWorkspaceId = uuid(input.targetWorkspaceId, code);
  const archiveObjectId = uuid(input.archiveObjectId, code);
  const archiveHash = digest(input.archiveHash, code);
  if (targetWorkspaceId !== enrolledTarget) fail(code);
  if (input.signal !== undefined && !(input.signal instanceof AbortSignal))
    fail(code);
  return {
    targetWorkspaceId,
    archiveObjectId,
    archiveHash,
    signal: input.signal,
  };
}

function pinsEqual(left: ProofPins, right: ProofPins): boolean {
  return PROOF_FIELDS.every((field) => left[field] === right[field]);
}

function proofFromRow(
  value: unknown,
  enrollment: LocalProjectMigrationEnrollment,
  request: RequestPins,
): ProofPins {
  const code: Failure = "LOCAL_AUTHORITY_UNAVAILABLE";
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      fail(code);
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    fail(code);
  const row = parsed as Record<string, unknown>;
  if (
    Object.keys(row).length !== PROOF_FIELDS.length ||
    PROOF_FIELDS.some((field) => !Object.hasOwn(row, field))
  ) {
    fail(code);
  }
  const pins = {} as Record<(typeof PROOF_FIELDS)[number], string>;
  for (const field of PROOF_FIELDS) pins[field] = text(row[field], code);
  if (!EXACT_US.test(pins.required_from) || !EXACT_US.test(pins.snapshot_at))
    fail(code);
  uuid(pins.artifact_id, code);
  uuid(pins.archive_object_id, code);
  uuid(pins.workspace_id, code);
  uuid(pins.target_workspace_id, code);
  uuid(pins.source_gate_id, code);
  uuid(pins.source_origin_id, code);
  uuid(pins.source_ledger_id, code);
  uuid(pins.gate_evidence_ledger_id, code);
  digest(pins.archive_hash, code);
  digest(pins.through_digest, code);
  digest(pins.bind_digest, code);
  if (!UINT.test(pins.archive_bytes) || BigInt(pins.archive_bytes) > UINT64_MAX)
    fail(code);
  const through = uint64(pins.through_cursor, code);
  const bind = uint64(pins.bind_cursor, code);
  if (bind === 0n) fail(code);
  if (
    pins.artifact_id !== enrollment.artifactId ||
    pins.archive_object_id !== request.archiveObjectId ||
    pins.archive_hash !== request.archiveHash ||
    pins.workspace_id !== enrollment.sourceWorkspaceId ||
    pins.target_workspace_id !== enrollment.targetWorkspaceId ||
    pins.source_gate_id !== enrollment.gateId ||
    pins.source_origin_id !== enrollment.originId ||
    pins.source_ledger_id !== enrollment.ledgerId ||
    pins.gate_evidence_ledger_id !== enrollment.gateLedgerId
  ) {
    fail(code);
  }
  sameInstant(pins.required_from, enrollment.requiredFrom, code);
  notAfterNow(instantMicros(pins.required_from, code), code);
  void through;
  return pins;
}

function hashReceipt(hash: Hash, cursor: string, receiptDigest: string): void {
  hash.update(cursor);
  hash.update("\0");
  hash.update(receiptDigest);
  hash.update("\n");
}

/**
 * Operator-enrolled local source authority. Archive bytes never supply source pins.
 * The job-role proof function is the only database read; ledger scans stay outside it.
 */
export class LocalProjectMigrationAuthority implements MigrationAuthorityPort {
  readonly #jobs: Pool;
  readonly #journal: TombstonePort;
  readonly #gateLedger: TransferGateLedgerPort;
  readonly #enrollment: LocalProjectMigrationEnrollment;

  constructor(
    jobs: Pool,
    journal: TombstonePort,
    gateLedger: TransferGateLedgerPort,
    enrollment: LocalProjectMigrationEnrollment,
  ) {
    this.#jobs = jobs;
    this.#journal = journal;
    this.#gateLedger = gateLedger;
    this.#enrollment = enrollmentOf(enrollment);
  }

  async acquire(
    input: MigrationAuthorityRequest,
  ): Promise<MigrationSourceBinding> {
    const request = requestOf(input, this.#enrollment.targetWorkspaceId);
    const code: Failure = "LOCAL_AUTHORITY_UNAVAILABLE";
    aborted(request.signal, code);
    const first = await this.#readProof(request, code);
    await this.#verifyGate(first, request, code);
    const second = await this.#readProof(request, code);
    if (!pinsEqual(first, second)) fail(code);
    const journalHead = await this.#coverageFingerprint(
      first,
      request.signal,
      code,
    );
    const third = await this.#readProof(request, code);
    if (!pinsEqual(first, third)) fail(code);
    const proof: MigrationSourceProof = {
      retirementId: this.#enrollment.gateId,
      sourceArtifactId: this.#enrollment.artifactId,
      archiveObjectId: request.archiveObjectId,
      archiveHash: request.archiveHash,
      targetWorkspaceId: this.#enrollment.targetWorkspaceId,
      sourceWorkspaceId: this.#enrollment.sourceWorkspaceId,
      sourceOriginId: this.#enrollment.originId,
      sourceLedgerId: this.#enrollment.ledgerId,
      requiredFrom: first.required_from,
      snapshotAt: first.snapshot_at,
      snapshotHead: {
        cursor: first.through_cursor,
        digest: first.through_digest,
      },
      through: { cursor: journalHead.cursor, digest: journalHead.digest },
      sourceGateId: this.#enrollment.gateId,
    };
    let closed = false;
    return {
      proof,
      records: () => {
        if (closed) fail(code);
        return this.#records(
          first,
          request,
          journalHead.cursor,
          journalHead.fingerprint,
          () => closed,
        );
      },
      assertCurrent: async () => {
        if (closed) fail(code);
        await this.#assertBinding(first, request, journalHead.fingerprint);
      },
      close: async () => {
        closed = true;
      },
    };
  }

  async #readProof(request: RequestPins, code: Failure): Promise<ProofPins> {
    aborted(request.signal, code);
    try {
      const raw = await withTenant(
        this.#jobs,
        this.#enrollment.sourceWorkspaceId,
        async (tx) => {
          const result = await tx.query(
            "SELECT public.transfer_artifact_proof($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid) AS proof",
            [
              this.#enrollment.gateId,
              this.#enrollment.artifactId,
              request.archiveObjectId,
              request.archiveHash,
              request.targetWorkspaceId,
            ],
          );
          return result.rows[0]?.proof ?? null;
        },
      );
      aborted(request.signal, code);
      return proofFromRow(raw, this.#enrollment, request);
    } catch (error) {
      rethrow(error, code);
    }
  }

  async #verifyGate(
    pins: ProofPins,
    request: RequestPins,
    code: Failure,
  ): Promise<void> {
    aborted(request.signal, code);
    let coverage: TransferGateCoverage;
    try {
      coverage = await this.#gateLedger.coverage({ signal: request.signal });
    } catch (error) {
      rethrow(error, code);
    }
    aborted(request.signal, code);
    if (
      coverage.ledger_id !== this.#enrollment.gateLedgerId ||
      coverage.origin_id !== this.#enrollment.originId
    ) {
      fail(code);
    }
    const retained = instantMicros(coverage.retained_from, code);
    const required = instantMicros(this.#enrollment.gateRequiredFrom, code);
    if (retained > required) fail(code);
    notAfterNow(required, code);
    const head = uint64(coverage.head?.cursor, code);
    digest(coverage.head?.digest, code);
    const bindCursor = uint64(pins.bind_cursor, code);
    if (bindCursor > head) fail(code);
    let previous = 0n;
    let prepared = false;
    let bound = false;
    try {
      for await (const record of this.#gateLedger.records({
        through: coverage.head.cursor,
        signal: request.signal,
      })) {
        aborted(request.signal, code);
        const cursor = this.#gateCursor(
          record,
          coverage.ledger_id,
          coverage.origin_id,
          code,
        );
        if (cursor <= previous || cursor > head) fail(code);
        previous = cursor;
        const intent = record.intent;
        if (intent.gate_id !== this.#enrollment.gateId) continue;
        if (
          intent.workspace_id !== this.#enrollment.sourceWorkspaceId ||
          intent.target_workspace_id !== this.#enrollment.targetWorkspaceId ||
          intent.origin_id !== this.#enrollment.originId
        ) {
          fail(code);
        }
        if (intent.action === "cancel" || intent.action === "finalize")
          fail(code);
        if (intent.action === "prepare") {
          if (bound) fail(code);
          prepared = true;
          continue;
        }
        if (intent.action === "bind") {
          if (!prepared || bound) fail(code);
          if (
            intent.export_job_id !== this.#enrollment.artifactId ||
            record.receipt.cursor !== pins.bind_cursor ||
            record.receipt.digest !== pins.bind_digest
          ) {
            fail(code);
          }
          bound = true;
          continue;
        }
        fail(code);
      }
    } catch (error) {
      rethrow(error, code);
    }
    aborted(request.signal, code);
    if (!prepared || !bound) fail(code);
  }

  #gateCursor(
    record: TransferGateRecord,
    ledgerId: string,
    originId: string,
    code: Failure,
  ): bigint {
    if (
      record?.intent?.version !== 1 ||
      record.intent.origin_id !== originId ||
      record.receipt?.ledger_id !== ledgerId
    ) {
      fail(code);
    }
    uuid(record.intent.gate_id, code);
    uuid(record.intent.workspace_id, code);
    uuid(record.intent.target_workspace_id, code);
    digest(record.receipt.digest, code);
    const cursor = uint64(record.receipt.cursor, code);
    if (cursor === 0n) fail(code);
    return cursor;
  }

  async #coverageFingerprint(
    pins: ProofPins,
    signal: AbortSignal | undefined,
    code: Failure,
  ): Promise<{ cursor: string; digest: string; fingerprint: string }> {
    aborted(signal, code);
    let coverage: TombstoneCoverage;
    try {
      coverage = await this.#journal.coverage({ signal });
    } catch (error) {
      rethrow(error, code);
    }
    aborted(signal, code);
    if (
      coverage.ledger_id !== this.#enrollment.ledgerId ||
      coverage.origin_id !== this.#enrollment.originId
    ) {
      fail(code);
    }
    const retained = instantMicros(coverage.retained_from, code);
    const required = instantMicros(pins.required_from, code);
    if (retained > required) fail(code);
    notAfterNow(required, code);
    const head = uint64(coverage.head?.cursor, code);
    const headDigest = digest(coverage.head?.digest, code);
    const snapshot = uint64(pins.through_cursor, code);
    if (snapshot > head) fail(code);
    if (!this.#journal.verifyHead) fail(code);
    await this.#journal.verifyHead({
      cursor: pins.through_cursor,
      digest: pins.through_digest,
      signal,
    });
    if (snapshot === head && headDigest !== pins.through_digest) fail(code);
    const hash = createHash("sha256");
    let previous = 0n;
    let found = snapshot === 0n;
    try {
      for await (const record of this.#journal.records({
        through: coverage.head.cursor,
        signal,
      })) {
        aborted(signal, code);
        this.#observeJournal(
          record,
          pins,
          coverage.ledger_id,
          coverage.origin_id,
          head,
          code,
          (cursor) => {
            if (cursor <= previous) fail(code);
            previous = cursor;
          },
          hash,
          () => {
            found = true;
          },
        );
      }
    } catch (error) {
      rethrow(error, code);
    }
    aborted(signal, code);
    if (!found) fail(code);
    return {
      cursor: coverage.head.cursor,
      digest: headDigest,
      fingerprint: hash.digest("hex"),
    };
  }

  #observeJournal(
    record: TombstoneRecord,
    pins: ProofPins,
    ledgerId: string,
    originId: string,
    head: bigint,
    code: Failure,
    advance: (cursor: bigint) => void,
    hash: Hash | null,
    markSnapshot: () => void,
  ): boolean {
    if (
      record?.intent?.version !== 1 ||
      record.intent.origin_id !== originId ||
      record.receipt?.ledger_id !== ledgerId
    ) {
      fail(code);
    }
    const workspaceId = uuid(record.intent.workspace_id, code);
    const receiptDigest = digest(record.receipt.digest, code);
    const cursor = uint64(record.receipt.cursor, code);
    if (cursor === 0n || cursor > head) fail(code);
    advance(cursor);
    if (record.receipt.cursor === pins.through_cursor) {
      if (receiptDigest !== pins.through_digest) fail(code);
      markSnapshot();
    }
    const subject = record.intent.subject;
    if (subject === null || typeof subject !== "object") fail(code);
    if (workspaceId !== this.#enrollment.sourceWorkspaceId) return false;
    if (subject.kind === "workspace") fail(code);
    if (subject.kind !== "visitor" && subject.kind !== "range") fail(code);
    if (hash) hashReceipt(hash, record.receipt.cursor, receiptDigest);
    return true;
  }

  async #rescanFingerprint(
    pins: ProofPins,
    signal: AbortSignal | undefined,
    code: Failure,
  ): Promise<string> {
    const scanned = await this.#coverageFingerprint(pins, signal, code);
    return scanned.fingerprint;
  }

  async #assertBinding(
    pins: ProofPins,
    request: RequestPins,
    fingerprint: string,
  ): Promise<void> {
    const code: Failure = "SOURCE_HISTORY_CHANGED";
    aborted(request.signal, code);
    const first = await this.#readProof(request, code);
    if (!pinsEqual(first, pins)) fail(code);
    await this.#verifyGate(first, request, code);
    const scanned = await this.#rescanFingerprint(first, request.signal, code);
    if (scanned !== fingerprint) fail(code);
    const again = await this.#readProof(request, code);
    if (!pinsEqual(again, pins)) fail(code);
  }

  async *#records(
    pins: ProofPins,
    request: RequestPins,
    throughCursor: string,
    fingerprint: string,
    closed: () => boolean,
  ): AsyncIterable<TombstoneRecord> {
    const code: Failure = "LOCAL_AUTHORITY_UNAVAILABLE";
    if (closed()) fail(code);
    aborted(request.signal, code);
    const head = uint64(throughCursor, code);
    const snapshot = uint64(pins.through_cursor, code);
    const hash = createHash("sha256");
    let previous = 0n;
    let found = snapshot === 0n;
    try {
      for await (const record of this.#journal.records({
        through: throughCursor,
        signal: request.signal,
      })) {
        if (closed()) fail(code);
        aborted(request.signal, code);
        const own = this.#observeJournal(
          record,
          pins,
          this.#enrollment.ledgerId,
          this.#enrollment.originId,
          head,
          code,
          (cursor) => {
            if (cursor <= previous) fail(code);
            previous = cursor;
          },
          hash,
          () => {
            found = true;
          },
        );
        if (!own) continue;
        yield record;
        if (closed()) fail(code);
        aborted(request.signal, code);
      }
    } catch (error) {
      rethrow(error, code);
    }
    if (closed()) fail(code);
    aborted(request.signal, code);
    if (!found || hash.digest("hex") !== fingerprint)
      fail("SOURCE_HISTORY_CHANGED");
  }
}
