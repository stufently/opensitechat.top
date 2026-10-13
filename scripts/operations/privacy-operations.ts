import { randomUUID, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { OperationError } from "./archive.js";
import type { TombstoneRecord } from "../../packages/domain/src/ports/tombstones.js";
import type { AuthoritativeJournal } from "./postgres.js";
import {
  CONTAINER_JOURNAL,
  CONTAINER_MIRROR,
  QUIESCENCE_NAME,
  journalOutsideInstallation,
  readQuiescenceProof,
  type Installation,
} from "./runtime.js";
import { join } from "node:path";

export type PrivacyPins = {
  hostJournal: string;
  hostMirror: string;
  originId: string;
  ledgerId: string;
  requiredFrom: string;
};

export type QuiescedRuntime = {
  directory: string;
  installation: Installation;
  assertOwned(): Promise<void>;
  runningServices(): Promise<string[]>;
  stopWriters(signal?: AbortSignal): Promise<void>;
  startServices(
    services: string[],
    image: string,
    signal?: AbortSignal,
  ): Promise<void>;
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function nests(parent: string, child: string) {
  const rel = relative(resolve(parent), resolve(child));
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
  );
}

export function assertPins(pins: PrivacyPins, roots: string[]) {
  if (!UUID_RE.test(pins.originId) || !UUID_RE.test(pins.ledgerId))
    throw new OperationError("INVALID_ARGUMENT");
  if (!Number.isFinite(Date.parse(pins.requiredFrom)))
    throw new OperationError("INVALID_ARGUMENT");
  journalOutsideInstallation(
    roots[0] ?? "/",
    pins.hostJournal,
    pins.hostMirror,
  );
  for (const root of roots) {
    if (!root) continue;
    if (
      nests(root, pins.hostJournal) ||
      nests(root, pins.hostMirror) ||
      nests(pins.hostJournal, root) ||
      nests(pins.hostMirror, root)
    )
      throw new OperationError("INVALID_DIRECTORY");
  }
  for (const path of [pins.hostJournal, pins.hostMirror]) {
    if (path.includes(`${sep}staging${sep}`) || path.endsWith(`${sep}staging`))
      throw new OperationError("INVALID_DIRECTORY");
  }
}

export async function pinsAvailable(pins: PrivacyPins) {
  for (const path of [pins.hostJournal, pins.hostMirror]) {
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(path);
    } catch {
      throw new OperationError("VERIFICATION_FAILED");
    }
    if (info.isSymbolicLink() || !info.isDirectory())
      throw new OperationError("VERIFICATION_FAILED");
  }
}

export async function replayIndependentJournal(input: {
  source: QuiescedRuntime;
  target: QuiescedRuntime;
  pins: PrivacyPins;
  forbiddenRoots: string[];
  signal?: AbortSignal;
  execute: (request: {
    pins: PrivacyPins;
    sourceProof: ReturnType<typeof readQuiescenceProof> extends Promise<infer T>
      ? T
      : never;
    targetProof: ReturnType<typeof readQuiescenceProof> extends Promise<infer T>
      ? T
      : never;
  }) => Promise<{
    ledger_id: string;
    origin_id: string;
    cursor: string;
    digest: string;
    pending_jobs: 0;
  }>;
}): Promise<{
  ledger_id: string;
  origin_id: string;
  cursor: string;
  digest: string;
  pending_jobs: 0;
}> {
  assertPins(input.pins, [
    input.source.directory,
    input.target.directory,
    ...input.forbiddenRoots,
  ]);
  await pinsAvailable(input.pins);
  await input.source.assertOwned();
  await input.source.stopWriters(input.signal);
  await input.target.assertOwned();
  await input.target.stopWriters(input.signal);
  if (
    (await input.source.runningServices()).some((service) =>
      ["api", "worker", "proxy"].includes(service),
    ) ||
    (await input.target.runningServices()).some((service) =>
      ["api", "worker", "proxy"].includes(service),
    )
  )
    throw new OperationError("VERIFICATION_FAILED");
  const sourceProof = await readQuiescenceProof(input.source.directory);
  const targetProof = await readQuiescenceProof(input.target.directory);
  if (
    sourceProof.installation_id !== input.source.installation.installation_id ||
    targetProof.installation_id !== input.target.installation.installation_id ||
    sourceProof.project !== input.source.installation.project ||
    targetProof.project !== input.target.installation.project
  )
    throw new OperationError("VERIFICATION_FAILED");
  const receipt = await input.execute({
    pins: input.pins,
    sourceProof,
    targetProof,
  });
  if (
    receipt.pending_jobs !== 0 ||
    receipt.ledger_id !== input.pins.ledgerId ||
    receipt.origin_id !== input.pins.originId
  )
    throw new OperationError("VERIFICATION_FAILED");
  return receipt;
}

export type OwnedJournalView = {
  ledger_id: string;
  origin_id: string;
  retained_from: string;
  head: { cursor: string; digest: string };
  records: {
    intent: unknown;
    receipt: { ledger_id: string; cursor: string; digest: string };
  }[];
};

export function journalAnchor(
  pins: PrivacyPins,
  receipt: { cursor: string; digest: string; pending_jobs: 0 },
  readOwned: () => Promise<OwnedJournalView>,
): AuthoritativeJournal {
  return {
    pending_jobs: 0,
    cursor: receipt.cursor,
    digest: receipt.digest,
    required_from: pins.requiredFrom,
    read: async () => {
      const coverage = await readOwned();
      if (
        coverage.ledger_id !== pins.ledgerId ||
        coverage.origin_id !== pins.originId ||
        coverage.head.cursor !== receipt.cursor ||
        coverage.head.digest !== receipt.digest ||
        Date.parse(coverage.retained_from) > Date.parse(pins.requiredFrom)
      )
        throw new OperationError("VERIFICATION_FAILED");
      return coverage;
    },
  };
}

export function sameNonce(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function containerPins(pins: PrivacyPins) {
  return {
    PRIVACY_JOURNAL_PATH: CONTAINER_JOURNAL,
    PRIVACY_JOURNAL_MIRROR_PATH: CONTAINER_MIRROR,
    PRIVACY_ORIGIN_ID: pins.originId,
    PRIVACY_LEDGER_ID: pins.ledgerId,
    PRIVACY_REQUIRED_FROM: pins.requiredFrom,
  };
}

export type RetirementReceipt = {
  schema_version: 1;
  retirement_id: string;
  source_installation_id: string;
  source_workspace_id: string;
  target_workspace_id: string;
  origin_id: string;
  ledger_id: string;
  required_from: string;
  archive_hash: string;
  cursor: string;
  digest: string;
};

const RETIREMENT_KEYS = [
  "schema_version",
  "retirement_id",
  "source_installation_id",
  "source_workspace_id",
  "target_workspace_id",
  "origin_id",
  "ledger_id",
  "required_from",
  "archive_hash",
  "cursor",
  "digest",
].join(",");

function outside(path: string, roots: string[]) {
  if (!isAbsolute(path) || resolve(path) !== path)
    throw new OperationError("INVALID_DIRECTORY");
  for (const root of roots) {
    if (root && (nests(root, path) || nests(path, root)))
      throw new OperationError("INVALID_DIRECTORY");
  }
}

async function readRegular(path: string): Promise<string> {
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isFile())
    throw new OperationError("VERIFICATION_FAILED");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 65536)
      throw new OperationError("VERIFICATION_FAILED");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

async function durablePrivateJson(path: string, value: unknown) {
  const directory = resolve(path, "..");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const parentInfo = await lstat(directory);
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory())
    throw new OperationError("VERIFICATION_FAILED");
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile())
      throw new OperationError("VERIFICATION_FAILED");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      if (error instanceof OperationError) throw error;
      throw new OperationError("VERIFICATION_FAILED");
    }
  }
  const temporary = `${path}.${randomUUID()}.partial`;
  try {
    const handle = await open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(JSON.stringify(value));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
    const parent = await open(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function readRetirementBinding(
  path: string,
  forbiddenRoots: string[],
): Promise<RetirementReceipt> {
  outside(path, forbiddenRoots);
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(await readRegular(path)) as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
    if (error instanceof OperationError) throw error;
    throw new OperationError("VERIFICATION_FAILED");
  }
  if (
    Object.keys(parsed).sort().join(",") !==
    RETIREMENT_KEYS.split(",").sort().join(",")
  )
    throw new OperationError("VERIFICATION_FAILED");
  const receipt = parsed as RetirementReceipt;
  if (
    receipt.schema_version !== 1 ||
    !UUID_RE.test(receipt.retirement_id) ||
    !UUID_RE.test(receipt.source_installation_id) ||
    !UUID_RE.test(receipt.source_workspace_id) ||
    !UUID_RE.test(receipt.target_workspace_id) ||
    !UUID_RE.test(receipt.origin_id) ||
    !UUID_RE.test(receipt.ledger_id) ||
    !Number.isFinite(Date.parse(receipt.required_from)) ||
    !/^[0-9a-f]{64}$/i.test(receipt.archive_hash) ||
    !/^(0|[1-9][0-9]*)$/.test(receipt.cursor) ||
    !/^[0-9a-f]{64}$/i.test(receipt.digest)
  )
    throw new OperationError("VERIFICATION_FAILED");
  return receipt;
}

export function retirementStale(
  receipt: RetirementReceipt,
  head: { cursor: string; digest: string },
) {
  return receipt.cursor !== head.cursor || receipt.digest !== head.digest;
}

export async function writeRetirementBinding(
  path: string,
  forbiddenRoots: string[],
  input: {
    retirementId?: string;
    sourceInstallationId: string;
    sourceWorkspaceId: string;
    targetWorkspaceId: string;
    archiveHash: string;
    pins: PrivacyPins;
    head: { cursor: string; digest: string };
  },
): Promise<RetirementReceipt> {
  outside(path, forbiddenRoots);
  if (
    !UUID_RE.test(input.sourceWorkspaceId) ||
    !UUID_RE.test(input.targetWorkspaceId) ||
    !/^[0-9a-f]{64}$/i.test(input.archiveHash)
  )
    throw new OperationError("INVALID_ARGUMENT");
  await mkdir(resolve(path, ".."), { recursive: true, mode: 0o700 });
  let retirement_id = input.retirementId;
  try {
    const existing = await readRetirementBinding(path, forbiddenRoots);
    if (retirement_id && existing.retirement_id !== retirement_id)
      throw new OperationError("VERIFICATION_FAILED");
    if (
      existing.source_installation_id !== input.sourceInstallationId ||
      existing.source_workspace_id !== input.sourceWorkspaceId ||
      existing.target_workspace_id !== input.targetWorkspaceId ||
      existing.origin_id !== input.pins.originId ||
      existing.ledger_id !== input.pins.ledgerId ||
      existing.required_from !== input.pins.requiredFrom ||
      existing.archive_hash !== input.archiveHash
    )
      throw new OperationError("VERIFICATION_FAILED");
    retirement_id = existing.retirement_id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const receipt: RetirementReceipt = {
    schema_version: 1,
    retirement_id: retirement_id ?? randomUUID(),
    source_installation_id: input.sourceInstallationId,
    source_workspace_id: input.sourceWorkspaceId,
    target_workspace_id: input.targetWorkspaceId,
    origin_id: input.pins.originId,
    ledger_id: input.pins.ledgerId,
    required_from: input.pins.requiredFrom,
    archive_hash: input.archiveHash,
    cursor: input.head.cursor,
    digest: input.head.digest,
  };
  await durablePrivateJson(path, receipt);
  return receipt;
}

export const MIGRATION_FENCE = "migration-retirement.json";

export type MigrationBinding = {
  retirementId: string;
  sourceWorkspaceId: string;
  sourceOriginId: string;
  sourceLedgerId: string;
  archiveHash: string;
  requiredFrom: string;
  through: { cursor: string; digest: string };
  records: () => AsyncIterable<TombstoneRecord>;
  assertCurrent: () => Promise<void>;
  close: () => Promise<void>;
};

function tombstoneRecord(
  value: OwnedJournalView["records"][number],
): TombstoneRecord {
  const intent = value.intent;
  if (!intent || typeof intent !== "object")
    throw new OperationError("VERIFICATION_FAILED");
  const body = intent as Record<string, unknown>;
  const subject = body.subject;
  const subjectKind =
    subject && typeof subject === "object"
      ? (subject as { kind?: unknown }).kind
      : undefined;
  if (
    body.version !== 1 ||
    typeof body.id !== "string" ||
    typeof body.origin_id !== "string" ||
    typeof body.workspace_id !== "string" ||
    typeof body.requested_at !== "string" ||
    typeof body.command_key_id !== "string" ||
    !Array.isArray(body.deleted_command_hashes) ||
    (subjectKind !== "workspace" &&
      subjectKind !== "visitor" &&
      subjectKind !== "range") ||
    typeof value.receipt?.ledger_id !== "string" ||
    typeof value.receipt.cursor !== "string" ||
    typeof value.receipt.digest !== "string"
  )
    throw new OperationError("VERIFICATION_FAILED");
  return {
    intent: intent as TombstoneRecord["intent"],
    receipt: {
      ledger_id: value.receipt.ledger_id,
      cursor: value.receipt.cursor,
      digest: value.receipt.digest,
    },
  };
}

export async function acquireMigrationRetirement(input: {
  targetWorkspaceId: string;
  archiveHash: string;
  source: QuiescedRuntime;
  sourceWorkspaceId: string;
  pins: PrivacyPins;
  retirementId?: string;
  readOwned: () => Promise<OwnedJournalView>;
}): Promise<MigrationBinding> {
  if (
    !UUID_RE.test(input.targetWorkspaceId) ||
    !UUID_RE.test(input.sourceWorkspaceId) ||
    !UUID_RE.test(input.source.installation.installation_id) ||
    !/^[0-9a-f]{64}$/i.test(input.archiveHash)
  )
    throw new OperationError("INVALID_ARGUMENT");
  const sourceDirectory = input.source.directory;
  assertPins(input.pins, [sourceDirectory]);
  await input.source.assertOwned();
  await input.source.stopWriters();
  if (
    (await input.source.runningServices()).some((service) =>
      ["api", "worker", "proxy"].includes(service),
    )
  )
    throw new OperationError("VERIFICATION_FAILED");
  const quiescence = await readQuiescenceProof(sourceDirectory);
  if (
    quiescence.installation_id !== input.source.installation.installation_id ||
    quiescence.observed_services.length !== 0
  )
    throw new OperationError("VERIFICATION_FAILED");
  const view = await input.readOwned();
  if (
    view.ledger_id !== input.pins.ledgerId ||
    view.origin_id !== input.pins.originId ||
    Date.parse(view.retained_from) > Date.parse(input.pins.requiredFrom)
  )
    throw new OperationError("VERIFICATION_FAILED");
  const receiptPath = join(sourceDirectory, "operations", "retirement.json");
  const fencePath = join(sourceDirectory, "operations", MIGRATION_FENCE);
  const receipt = await writeRetirementBinding(receiptPath, [], {
    retirementId: input.retirementId,
    sourceInstallationId: input.source.installation.installation_id,
    sourceWorkspaceId: input.sourceWorkspaceId,
    targetWorkspaceId: input.targetWorkspaceId,
    archiveHash: input.archiveHash,
    pins: input.pins,
    head: view.head,
  });
  let previousFence: Record<string, unknown> | undefined;
  try {
    previousFence = JSON.parse(await readRegular(fencePath)) as Record<
      string,
      unknown
    >;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new OperationError("VERIFICATION_FAILED");
  }
  if (
    previousFence &&
    (previousFence.retirement_id !== receipt.retirement_id ||
      previousFence.target_workspace_id !== input.targetWorkspaceId ||
      previousFence.archive_hash !== input.archiveHash ||
      previousFence.source_installation_id !==
        input.source.installation.installation_id ||
      previousFence.source_workspace_id !== input.sourceWorkspaceId ||
      previousFence.required_from !== input.pins.requiredFrom ||
      previousFence.revoked !== false)
  )
    throw new OperationError("VERIFICATION_FAILED");
  const fence = {
    schema_version: 1,
    retirement_id: receipt.retirement_id,
    source_installation_id: input.source.installation.installation_id,
    source_workspace_id: input.sourceWorkspaceId,
    target_workspace_id: input.targetWorkspaceId,
    source_origin_id: input.pins.originId,
    source_ledger_id: input.pins.ledgerId,
    archive_hash: input.archiveHash,
    required_from: input.pins.requiredFrom,
    cursor: view.head.cursor,
    digest: view.head.digest,
    nonce: quiescence.nonce,
    revoked: false,
  };
  await durablePrivateJson(fencePath, fence);
  let open = true;
  const through = { cursor: view.head.cursor, digest: view.head.digest };
  const boundNonce = quiescence.nonce;
  const assertCurrent = async () => {
    try {
      if (!open) throw new OperationError("VERIFICATION_FAILED");
      const current = JSON.parse(await readRegular(fencePath)) as Record<
        string,
        unknown
      >;
      const disk = await readRetirementBinding(receiptPath, []);
      if (
        current.revoked !== false ||
        current.retirement_id !== receipt.retirement_id ||
        current.nonce !== boundNonce ||
        current.cursor !== through.cursor ||
        current.digest !== through.digest ||
        current.source_installation_id !==
          input.source.installation.installation_id ||
        current.source_workspace_id !== input.sourceWorkspaceId ||
        current.target_workspace_id !== input.targetWorkspaceId ||
        current.source_origin_id !== input.pins.originId ||
        current.source_ledger_id !== input.pins.ledgerId ||
        current.archive_hash !== input.archiveHash ||
        current.required_from !== input.pins.requiredFrom ||
        disk.retirement_id !== receipt.retirement_id ||
        disk.cursor !== through.cursor ||
        disk.digest !== through.digest ||
        disk.source_installation_id !==
          input.source.installation.installation_id ||
        disk.source_workspace_id !== input.sourceWorkspaceId ||
        disk.target_workspace_id !== input.targetWorkspaceId ||
        disk.origin_id !== input.pins.originId ||
        disk.ledger_id !== input.pins.ledgerId ||
        disk.required_from !== input.pins.requiredFrom ||
        disk.archive_hash !== input.archiveHash
      )
        throw new OperationError("VERIFICATION_FAILED");
      if ((await input.source.runningServices()).length !== 0)
        throw new OperationError("VERIFICATION_FAILED");
      const proof = await readQuiescenceProof(sourceDirectory);
      if (
        proof.nonce !== boundNonce ||
        proof.installation_id !== input.source.installation.installation_id
      )
        throw new OperationError("VERIFICATION_FAILED");
      const fresh = await input.readOwned();
      if (
        fresh.head.cursor !== through.cursor ||
        fresh.head.digest !== through.digest ||
        fresh.ledger_id !== input.pins.ledgerId ||
        fresh.origin_id !== input.pins.originId ||
        Date.parse(fresh.retained_from) > Date.parse(input.pins.requiredFrom)
      )
        throw new OperationError("VERIFICATION_FAILED");
    } catch (error) {
      if (error instanceof OperationError) throw error;
      throw new OperationError("VERIFICATION_FAILED");
    }
  };
  return {
    retirementId: receipt.retirement_id,
    sourceWorkspaceId: input.sourceWorkspaceId,
    sourceOriginId: input.pins.originId,
    sourceLedgerId: input.pins.ledgerId,
    archiveHash: input.archiveHash,
    requiredFrom: input.pins.requiredFrom,
    through,
    records() {
      return (async function* () {
        for (const record of view.records) yield tombstoneRecord(record);
      })();
    },
    assertCurrent,
    close: async () => {
      open = false;
    },
  };
}

export { QUIESCENCE_NAME };
