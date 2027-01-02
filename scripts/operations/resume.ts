import { dirname } from "node:path";
import type { PoolClient } from "pg";
import {
  readOperationsState,
  writeOperationsState,
} from "../../packages/contracts/src/operations.js";
import { schemaReady } from "../../packages/db/src/migrate.js";
import { acquireOperationLock } from "./runtime.js";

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
