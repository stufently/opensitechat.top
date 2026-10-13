import { createHash, createHmac } from "node:crypto";
import { DomainError } from "../../../contracts/src/common.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type {
  TombstoneIntent,
  TombstoneReceipt,
  TombstoneRecord,
  TombstoneCoverage,
  TombstonePort,
  ReplayInput,
  ReplayReceipt,
} from "../ports/tombstones.js";

export type DeletedCommandInput = {
  workspaceId: string;
  command: "message.send" | "conversation.create";
  conversationId?: string;
  actorScope: string;
  key: string;
};

type Queryable = {
  query: (
    sql: string,
    params?: readonly unknown[],
  ) => Promise<{ rows: unknown[] }>;
};

export function requesterHash(hashingKey: string, userId: string): string {
  return createHmac("sha256", hashingKey)
    .update("privacy.requester.v1\0")
    .update(userId)
    .digest("hex");
}

export function commandKeyId(hashingKey: string): string {
  const out = Buffer.from(
    createHash("sha256").update(hashingKey, "utf8").digest().subarray(0, 16),
  );
  out[6] = (out[6]! & 0x0f) | 0x50;
  out[8] = (out[8]! & 0x3f) | 0x80;
  const hex = out.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function deletedCommandHash(
  hashingKey: string,
  input: DeletedCommandInput,
): string {
  const canonical = JSON.stringify([
    "privacy.deleted-command.v1",
    input.workspaceId,
    input.command,
    input.conversationId ?? null,
    input.actorScope,
    input.key,
  ]);
  return createHmac("sha256", hashingKey)
    .update(canonical, "utf8")
    .digest("hex");
}

function bind(values: readonly unknown[]): never[] {
  return values as never[];
}

export async function assertCommandNotDeleted(
  tx: Queryable,
  hashingKey: string | undefined,
  input: DeletedCommandInput,
): Promise<void> {
  if (
    input.command !== "message.send" &&
    input.command !== "conversation.create"
  ) {
    throw new DomainError(400, "INVALID_INPUT");
  }
  if (!hashingKey) {
    const present = (
      await tx.query("SELECT 1 AS found FROM deleted_command_keys LIMIT 1")
    ).rows[0];
    if (present) throw new DomainError(503, "PRIVACY_KEY_UNAVAILABLE");
    return;
  }
  const keyId = commandKeyId(hashingKey);
  if (!UUID_RE.test(keyId))
    throw new DomainError(503, "PRIVACY_KEY_UNAVAILABLE");
  const mismatch = (
    await tx.query(
      "SELECT command_key_id FROM deleted_command_keys WHERE command_key_id IS DISTINCT FROM $1 LIMIT 1",
      bind([keyId]),
    )
  ).rows[0];
  if (mismatch) throw new DomainError(503, "PRIVACY_KEY_UNAVAILABLE");
  const digest = deletedCommandHash(hashingKey, input);
  const hit = (
    await tx.query(
      "SELECT 1 AS found FROM deleted_command_keys WHERE command_key_id = $1 AND digest = $2 LIMIT 1",
      bind([keyId, digest]),
    )
  ).rows[0];
  if (hit) throw new DomainError(410, "CONTENT_DELETED");
}
