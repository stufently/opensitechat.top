import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  readOperationsState,
  writeOperationsState,
  operationsBlocked,
  type OperationsState,
} from "../packages/contracts/src/operations.js";
test("configured missing/private-invalid operation state cannot open traffic; atomic valid state preserves private permissions", async () => {
  const directory = await mkdtemp("/var/tmp/osc-state-");
  const path = join(directory, "state.json");
  const state: OperationsState = {
    schema_version: 1,
    installation_id: randomUUID(),
    operation_id: randomUUID(),
    kind: "upgrade",
    stage: "failed",
    started_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  try {
    expect(await readOperationsState(undefined)).toBeUndefined();
    await expect(readOperationsState(path)).rejects.toThrow(
      "OPERATIONS_STATE_INVALID",
    );
    await writeOperationsState(path, state);
    expect(await readOperationsState(path)).toEqual(state);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(operationsBlocked(state)).toBe(true);
    expect(operationsBlocked({ ...state, stage: "idle" })).toBe(false);
    await writeFile(join(directory, "public.json"), await readFile(path), {
      mode: 0o644,
    });
    await chmod(join(directory, "public.json"), 0o644);
    await expect(
      readOperationsState(join(directory, "public.json")),
    ).rejects.toThrow();
    await symlink(path, join(directory, "linked.json"));
    await expect(
      readOperationsState(join(directory, "linked.json")),
    ).rejects.toThrow();
    await writeFile(path, JSON.stringify({ ...state, secret: "forbidden" }));
    await expect(readOperationsState(path)).rejects.toThrow();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
