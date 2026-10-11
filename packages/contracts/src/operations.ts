import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

const uuid = Type.String({
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
});
const timestamp = Type.String({
  pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$",
});
export const OperationsStateSchema = Type.Object(
  {
    schema_version: Type.Literal(1),
    installation_id: uuid,
    operation_id: uuid,
    kind: Type.Union([
      Type.Literal("install"),
      Type.Literal("backup"),
      Type.Literal("restore"),
      Type.Literal("upgrade"),
    ]),
    stage: Type.Union([
      Type.Literal("awaiting_setup"),
      Type.Literal("quiescing"),
      Type.Literal("snapshotting"),
      Type.Literal("restoring"),
      Type.Literal("migrating"),
      Type.Literal("verifying"),
      Type.Literal("failed"),
      Type.Literal("idle"),
    ]),
    started_at: timestamp,
    updated_at: timestamp,
    previous_image: Type.Optional(Type.String({ maxLength: 512 })),
    target_image: Type.Optional(Type.String({ maxLength: 512 })),
    backup_id: Type.Optional(uuid),
    safe_error: Type.Optional(
      Type.String({ pattern: "^[A-Z][A-Z0-9_]{0,63}$" }),
    ),
  },
  { additionalProperties: false },
);
export type OperationsState = Static<typeof OperationsStateSchema>;
export function operationsBlocked(state: OperationsState | undefined) {
  return state !== undefined && state.stage !== "idle";
}
export async function readOperationsState(
  path: string | undefined,
): Promise<OperationsState | undefined> {
  if (!path) return undefined;
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch(() => {
    throw new Error("OPERATIONS_STATE_INVALID");
  });
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 65536 || (stat.mode & 0o077) !== 0)
      throw new Error();
    const state = JSON.parse(await handle.readFile("utf8"));
    if (
      !Value.Check(OperationsStateSchema, state) ||
      !Number.isFinite(Date.parse(state.started_at)) ||
      !Number.isFinite(Date.parse(state.updated_at))
    )
      throw new Error();
    return state;
  } catch {
    throw new Error("OPERATIONS_STATE_INVALID");
  } finally {
    await handle.close();
  }
}
export async function writeOperationsState(
  path: string,
  state: OperationsState,
): Promise<void> {
  if (!Value.Check(OperationsStateSchema, state))
    throw new Error("OPERATIONS_STATE_INVALID");
  const directory = dirname(resolve(path));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.partial`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(state));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
    const parent = await open(directory, constants.O_RDONLY);
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    await rm(temporary, { force: true });
  }
}
