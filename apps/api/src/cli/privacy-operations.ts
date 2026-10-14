import { closeDrainedPools } from "../transfer-runtime.js";
import { timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { PrivacyQueueCleaner } from "../../../../packages/adapters/src/privacy/queue.js";
import {
  enrollLocalTombstoneStore,
  LocalTombstoneStore,
} from "../../../../packages/adapters/src/privacy/tombstones.js";
import { enrollLocalTransferGateLedger } from "../../../../packages/adapters/src/portability/transfer/gate-ledger.js";
import { loadConfig } from "../../../../packages/contracts/src/config.js";
import { createStorage } from "../storage.js";
import { PrivacyService } from "../../../../packages/domain/src/privacy/deletion.js";

/** Internal shutdown boundary; callers retain borrowed pools until owned work stops. */
export async function stopPrivacyOperatorResources(
  privacy: Pick<PrivacyService, "stop"> | undefined,
  cleaner: Pick<PrivacyQueueCleaner, "stop">,
  pools: readonly Pick<Pool, "end">[],
): Promise<void> {
  const failures: unknown[] = [];
  try {
    await privacy?.stop();
  } catch (error) {
    failures.push(error);
  }
  try {
    await cleaner.stop();
  } catch (error) {
    failures.push(error);
  }
  await closeDrainedPools(pools, failures);
  if (failures.length) throw failures[0];
}

type Proof = {
  schema_version: 1;
  installation_id: string;
  project: string;
  observed_services: [];
  nonce: string;
  stopped_at: string;
};

async function readProof(path: string | undefined): Promise<Proof> {
  if (!path) throw new Error("VERIFICATION_FAILED");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 65536 || (stat.mode & 0o077) !== 0)
      throw new Error("VERIFICATION_FAILED");
    const body = JSON.parse(await handle.readFile("utf8")) as Record<
      string,
      unknown
    >;
    if (
      body.schema_version !== 1 ||
      typeof body.installation_id !== "string" ||
      typeof body.project !== "string" ||
      !Array.isArray(body.observed_services) ||
      body.observed_services.length !== 0 ||
      typeof body.nonce !== "string" ||
      !/^[0-9a-f]{64}$/.test(body.nonce) ||
      typeof body.stopped_at !== "string" ||
      !Number.isFinite(Date.parse(body.stopped_at)) ||
      Object.hasOwn(body, "stopped") ||
      Object.hasOwn(body, "trusted")
    )
      throw new Error("VERIFICATION_FAILED");
    return {
      schema_version: 1,
      installation_id: body.installation_id,
      project: body.project,
      observed_services: [],
      nonce: body.nonce,
      stopped_at: body.stopped_at,
    };
  } finally {
    await handle.close();
  }
}

function same(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function refuseCustomerFlags(argv: string[]) {
  if (
    argv.some((item) =>
      ["--stopped", "--trusted", "--lifecycle", "--archive"].includes(item),
    )
  )
    throw new Error("INVALID_ARGUMENT");
}

export async function runPrivacyOperator(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
) {
  refuseCustomerFlags(argv);
  const [command, ...extra] = argv;
  if (
    extra.length ||
    (command !== "enroll" &&
      command !== "enroll-transfer" &&
      command !== "replay" &&
      command !== "journal")
  )
    throw new Error("INVALID_ARGUMENT");
  if (command === "enroll-transfer") {
    if (env.OSC_OPERATOR_COMMAND !== "enroll-transfer")
      throw new Error("INVALID_ARGUMENT");
    const directory = env.OSC_ENROLL_JOURNAL_DIRECTORY;
    const backupDirectory = env.OSC_ENROLL_JOURNAL_MIRROR;
    const originId = env.OSC_ENROLL_ORIGIN_ID;
    const retainedFrom = env.OSC_ENROLL_REQUIRED_FROM;
    if (!directory || !backupDirectory || !originId || !retainedFrom)
      throw new Error("INVALID_ARGUMENT");
    const coverage = await enrollLocalTransferGateLedger({
      directory,
      backupDirectory,
      originId,
      retainedFrom,
    });
    return {
      ok: true as const,
      operation: "enroll-transfer" as const,
      ledger_id: coverage.ledger_id,
      origin_id: coverage.origin_id,
      required_from: coverage.retained_from,
      cursor: coverage.head.cursor,
      digest: coverage.head.digest,
    };
  }
  if (command === "enroll") {
    if (env.OSC_OPERATOR_COMMAND !== "install")
      throw new Error("INVALID_ARGUMENT");
    const directory = env.OSC_ENROLL_JOURNAL_DIRECTORY;
    const backupDirectory = env.OSC_ENROLL_JOURNAL_MIRROR;
    const originId = env.OSC_ENROLL_ORIGIN_ID;
    const retainedFrom = env.OSC_ENROLL_REQUIRED_FROM;
    if (!directory || !backupDirectory || !originId || !retainedFrom)
      throw new Error("INVALID_ARGUMENT");
    const coverage = await enrollLocalTombstoneStore({
      directory,
      backupDirectory,
      originId,
      retainedFrom,
    });
    return {
      ok: true as const,
      operation: "enroll" as const,
      ledger_id: coverage.ledger_id,
      origin_id: coverage.origin_id,
      required_from: coverage.retained_from,
      cursor: coverage.head.cursor,
      digest: coverage.head.digest,
    };
  }
  const config = loadConfig(env);
  const journal = config.privacyJournal;
  if (!journal) throw new Error("PRIVACY_COVERAGE_UNAVAILABLE");
  const source = await readProof(env.OSC_SOURCE_QUIESCENCE_FILE);
  const target = await readProof(env.OSC_TARGET_QUIESCENCE_FILE);
  if (
    !env.OSC_SOURCE_QUIESCENCE_NONCE ||
    !env.OSC_TARGET_QUIESCENCE_NONCE ||
    !same(source.nonce, env.OSC_SOURCE_QUIESCENCE_NONCE) ||
    !same(target.nonce, env.OSC_TARGET_QUIESCENCE_NONCE) ||
    source.installation_id !== env.OSC_SOURCE_INSTALLATION_ID ||
    target.installation_id !== env.OSC_TARGET_INSTALLATION_ID
  )
    throw new Error("VERIFICATION_FAILED");
  const store = new LocalTombstoneStore({
    directory: journal.directory,
    backupDirectory: journal.backupDirectory,
    originId: journal.originId,
  });
  if (command === "journal") {
    const coverage = await store.coverage();
    if (
      coverage.ledger_id !== journal.ledgerId ||
      coverage.origin_id !== journal.originId ||
      Date.parse(coverage.retained_from) > Date.parse(journal.requiredFrom)
    )
      throw new Error("PRIVACY_COVERAGE_UNAVAILABLE");
    const records = [];
    for await (const record of store.records({ through: coverage.head.cursor }))
      records.push({ intent: record.intent, receipt: record.receipt });
    return {
      ok: true as const,
      operation: "journal" as const,
      ledger_id: coverage.ledger_id,
      origin_id: coverage.origin_id,
      retained_from: coverage.retained_from,
      head: coverage.head,
      records,
    };
  }
  const tenant = new Pool({ connectionString: config.tenantUrl, max: 2 });
  const jobs = new Pool({ connectionString: config.jobUrl, max: 2 });
  const auth = new Pool({ connectionString: config.authUrl, max: 1 });
  const storage = createStorage(config);
  const cleaner = new PrivacyQueueCleaner(config.jobUrl);
  let privacy: PrivacyService | undefined;
  let stopPromise: Promise<void> | undefined;
  const stop = () => {
    stopPromise ??= (async () => {
      await stopPrivacyOperatorResources(privacy, cleaner, [
        tenant,
        jobs,
        auth,
      ]);
    })();
    return stopPromise;
  };
  try {
    await auth.query("SELECT 1");
    await cleaner.start();
    privacy = new PrivacyService(tenant, storage, store, {
      hashingKey: config.hashingKey,
      queue: cleaner,
    });
    const coverage = await store.coverage();
    if (
      coverage.ledger_id !== journal.ledgerId ||
      coverage.origin_id !== journal.originId ||
      Date.parse(coverage.retained_from) > Date.parse(journal.requiredFrom)
    )
      throw new Error("PRIVACY_COVERAGE_UNAVAILABLE");
    const receipt = await privacy.replayAfterSourceStop(jobs, {
      expectedLedgerId: journal.ledgerId,
      expectedOriginId: journal.originId,
      requiredFrom: journal.requiredFrom,
      through: coverage.head,
    });
    if (receipt.pending_jobs !== 0)
      throw new Error("PRIVACY_COVERAGE_UNAVAILABLE");
    return {
      ok: true as const,
      operation: "replay" as const,
      ledger_id: receipt.ledger_id,
      origin_id: receipt.origin_id,
      cursor: receipt.cursor,
      digest: receipt.digest,
      pending_jobs: 0 as const,
      completed_at: receipt.completed_at,
    };
  } finally {
    await stop();
  }
}

async function main() {
  const result = await runPrivacyOperator(process.argv.slice(2));
  console.log(JSON.stringify(result));
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : "";
    const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(message)
      ? message
      : "PRIVACY_COVERAGE_UNAVAILABLE";
    console.error(JSON.stringify({ ok: false, code }));
    process.exitCode = 1;
  });
}
