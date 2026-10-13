import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { acquireOperationLock } from "../../../../scripts/operations/runtime.js";
import { fileURLToPath } from "node:url";
import { Pool, type PoolClient } from "pg";
import { loadConfig } from "../../../../packages/contracts/src/config.js";
import {
  readOperationsState,
  writeOperationsState,
} from "../../../../packages/contracts/src/operations.js";
import { schemaReady } from "../../../../packages/db/src/migrate.js";
import { buildApp } from "../app.js";

// Trusted local operator command only. There is deliberately no HTTP renewal.
export async function renewSetupToken(pool: Pool, token: string) {
  if (token.length < 32) throw new Error("INVALID_SETUP_TOKEN");
  const client = await pool.connect();
  let locked = false;
  try {
    locked = (
      await client.query("SELECT pg_try_advisory_lock(710091)AS acquired")
    ).rows[0].acquired;
    if (!locked) throw new Error("SETUP_IN_PROGRESS");
    if (
      (await client.query("SELECT owner_id FROM installation WHERE id=1"))
        .rows[0]?.owner_id
    )
      throw new Error("ALREADY_INSTALLED");
    await client.query(
      "INSERT INTO setup_bootstrap(id,token_hash,expires_at)VALUES(1,$1,now()+interval '30 minutes')ON CONFLICT(id)DO UPDATE SET token_hash=excluded.token_hash,expires_at=excluded.expires_at,consumed_at=NULL",
      [createHash("sha256").update(token).digest("hex")],
    );
  } finally {
    if (locked)
      await client.query("SELECT pg_advisory_unlock(710091)").catch(() => {});
    client.release();
  }
}
async function input(path?: string) {
  if (path) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.mode & 0o077 || stat.size > 65536)
        throw new Error("INVALID_INPUT");
      return JSON.parse(await handle.readFile("utf8"));
    } finally {
      await handle.close();
    }
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 65536) throw new Error("INVALID_INPUT");
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export type TrustedReplayProof = {
  ledger_id: string;
  origin_id: string;
  cursor: string;
  digest: string;
  pending_jobs: 0;
};

export async function resumeOperations(
  pool: { connect(): Promise<PoolClient> },
  path: string,
  options: {
    hostLockHeld?: boolean;
    trustedReplay?: () => Promise<TrustedReplayProof>;
    databaseClearance?: boolean;
  } = {},
): Promise<string> {
  const hostLock = options.hostLockHeld
    ? undefined
    : await acquireOperationLock(dirname(path));
  let client: PoolClient | undefined;
  let locked = false;
  try {
    client = await pool.connect();
    locked = (
      await client.query("SELECT pg_try_advisory_lock(710090)AS acquired")
    ).rows[0].acquired;
    if (!locked) throw new Error("OPERATION_BUSY");
    const state = await readOperationsState(path);
    if (!state) throw new Error("INVALID_OPERATION_STATE");
    if (state.kind === "restore") {
      if (state.stage !== "verifying") throw new Error("HOST_REPLAY_REQUIRED");
      if (options.trustedReplay) {
        const proof = await options.trustedReplay();
        if (
          proof.pending_jobs !== 0 ||
          typeof proof.ledger_id !== "string" ||
          typeof proof.origin_id !== "string" ||
          typeof proof.cursor !== "string" ||
          !/^[0-9a-f]{64}$/i.test(proof.digest)
        )
          throw new Error("VERIFICATION_FAILED");
      } else if (options.databaseClearance) {
        let required: unknown;
        try {
          required = (
            await client.query("SELECT privacy_requires_replay() AS required")
          ).rows[0]?.required;
        } catch {
          throw new Error("VERIFICATION_FAILED");
        }
        if (required !== false) throw new Error("VERIFICATION_FAILED");
      } else throw new Error("HOST_REPLAY_REQUIRED");
    } else if (!(state.kind === "install" && state.stage === "awaiting_setup"))
      throw new Error("INVALID_OPERATION_STATE");
    if (
      !(await schemaReady(client)) ||
      !(await client.query("SELECT owner_id FROM installation WHERE id=1"))
        .rows[0]?.owner_id
    )
      throw new Error("VERIFICATION_FAILED");
    await writeOperationsState(path, {
      ...state,
      stage: "idle",
      updated_at: new Date().toISOString(),
    });
    return state.operation_id;
  } finally {
    if (locked)
      await client?.query("SELECT pg_advisory_unlock(710090)").catch(() => {});
    client?.release();
    await hostLock?.release();
  }
}

async function main() {
  const [command = "setup", flag, path, ...extra] = process.argv.slice(2);
  if (
    extra.length ||
    (flag && !["--input-file", "--token-file"].includes(flag)) ||
    (flag && !path)
  )
    throw new Error("INVALID_ARGUMENTS");
  const config = loadConfig();
  if (command === "setup") {
    if (flag && flag !== "--input-file") throw new Error("INVALID_ARGUMENTS");
    const data = await input(flag === "--input-file" ? path : undefined);
    if (typeof data.setup_token !== "string") throw new Error("INVALID_INPUT");
    const { setup_token: token, ...payload } = data;
    const app = await buildApp({ ...config, log: false }, new Map());
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/setup",
        headers: { "x-setup-token": token },
        payload,
      });
      if (response.statusCode !== 201)
        throw new Error(response.json().error?.code ?? "SETUP_FAILED");
      console.log(
        JSON.stringify({
          ok: true,
          operation: "setup",
          workspace_id: response.json().workspace_id,
        }),
      );
    } finally {
      await app.close();
    }
  } else if (command === "renew") {
    if (flag !== "--token-file") throw new Error("INVALID_ARGUMENTS");
    const token = randomBytes(32).toString("base64url");
    const file = await open(path!, "wx", 0o600);
    const pool = new Pool({ connectionString: config.authUrl, max: 1 });
    let done = false;
    try {
      await file.writeFile(`${token}\n`);
      await file.sync();
      await renewSetupToken(pool, token);
      done = true;
      console.log(
        JSON.stringify({
          ok: true,
          operation: "renew",
          expires_in_seconds: 1800,
        }),
      );
    } finally {
      await file.close();
      await pool.end();
      if (!done) await rm(path!, { force: true });
    }
  } else if (command === "resume") {
    if (flag || !config.operationsStatePath)
      throw new Error("INVALID_ARGUMENTS");
    const pool = new Pool({ connectionString: config.authUrl, max: 1 });
    try {
      const operationId = await resumeOperations(
        pool,
        config.operationsStatePath,
      );
      console.log(
        JSON.stringify({
          ok: true,
          operation: "resume",
          operation_id: operationId,
        }),
      );
    } finally {
      await pool.end();
    }
  } else throw new Error("INVALID_ARGUMENTS");
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
      ? error.message
      : "SETUP_FAILED";
    console.error(JSON.stringify({ ok: false, code }));
    process.exitCode = 1;
  });
}
