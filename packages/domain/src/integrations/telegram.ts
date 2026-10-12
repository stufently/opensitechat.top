import {
  createHmac,
  createHash,
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import { memberTx, audit } from "../workspaces/service.js";
import { assertNotificationId } from "../notifications/preferences.js";
function aad(row: { id: string; workspace_id: string; membership_id: string }) {
  return Buffer.from(
    JSON.stringify([row.workspace_id, row.membership_id, row.id]),
  );
}
function seal(value: string, key: string, row: Parameters<typeof aad>[0]) {
  const nonce = randomBytes(12),
    cipher = createCipheriv(
      "aes-256-gcm",
      createHash("sha256").update(key).digest(),
      nonce,
    );
  cipher.setAAD(aad(row));
  return Buffer.concat([
    nonce,
    cipher.update(value),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64");
}
export function decryptTelegramDestination(
  row: Parameters<typeof aad>[0] & { sealed: string },
  key: string,
) {
  const bytes = Buffer.from(row.sealed, "base64"),
    decipher = createDecipheriv(
      "aes-256-gcm",
      createHash("sha256").update(key).digest(),
      bytes.subarray(0, 12),
    );
  decipher.setAAD(aad(row));
  decipher.setAuthTag(bytes.subarray(-16));
  const destination = Buffer.concat([
    decipher.update(bytes.subarray(12, -16)),
    decipher.final(),
  ]).toString();
  if (!/^-?[1-9][0-9]{0,19}$/.test(destination))
    throw Error("Invalid Telegram destination");
  return destination;
}
function safe(row: any) {
  return {
    id: row.id as string,
    kind: row.kind as "private" | "group",
    chat_type: row.chat_type as "private" | "group" | "supergroup",
    created_at: row.created_at.toISOString() as string,
    revoked_at: (row.revoked_at?.toISOString() as string | null) ?? null,
  };
}
export class TelegramService {
  constructor(
    private pool: Pool,
    private authPool: Pool,
    private config: { hashingKey: string; masterKey: string },
  ) {
    if (config.hashingKey.length < 32 || config.masterKey.length < 32)
      throw Error("Invalid Telegram keys");
  }
  private hash(value: string) {
    return createHmac("sha256", this.config.hashingKey)
      .update(value)
      .digest("hex");
  }
  issueCode(actor: Member, input: { kind: "private" | "group" }) {
    if (
      !input ||
      Object.keys(input).some((k) => k !== "kind") ||
      !["private", "group"].includes(input.kind)
    )
      throw new DomainError(422, "INVALID_TELEGRAM_KIND");
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        if (input.kind === "group") requireRole(current, "admin");
        const code = `osc_tg_${randomBytes(32).toString("base64url")}`;
        const row = (
          await tx.query(
            "INSERT INTO telegram_codes(workspace_id,membership_id,user_id,kind,issued_role,membership_barrier,code_hash) SELECT workspace_id,id,user_id,$2,role,updated_at,$3 FROM memberships WHERE id=$1 RETURNING id,expires_at",
            [current.membershipId, input.kind, this.hash(code)],
          )
        ).rows[0];
        await audit(tx, current, "telegram.code_issued", row.id);
        return {
          id: row.id as string,
          code,
          expires_at: row.expires_at.toISOString() as string,
        };
      },
      true,
    );
  }
  // Only the trusted provider webhook boundary calls this method, never dashboard input.
  async connect(
    code: string,
    chat: { id: string; type: "private" | "group" | "supergroup" },
  ) {
    if (
      typeof code !== "string" ||
      !/^osc_tg_[A-Za-z0-9_-]{43}$/.test(code) ||
      !chat ||
      Object.keys(chat).some((k) => !["id", "type"].includes(k)) ||
      typeof chat.id !== "string" ||
      !/^-?[1-9][0-9]{0,19}$/.test(chat.id) ||
      !["private", "group", "supergroup"].includes(chat.type) ||
      (chat.type === "private") !== !chat.id.startsWith("-")
    )
      throw new DomainError(409, "TELEGRAM_CODE_INVALID");
    const hash = this.hash(code),
      found = (
        await this.authPool.query(
          "SELECT * FROM auth_telegram_code_lookup WHERE code_hash=$1",
          [hash],
        )
      ).rows[0];
    if (!found) throw new DomainError(409, "TELEGRAM_CODE_INVALID");
    const actor: Member = {
      kind: "member",
      workspaceId: found.workspace_id,
      membershipId: found.membership_id,
      userId: found.user_id,
      role: found.issued_role,
    };
    try {
      return await memberTx(
        this.pool,
        actor,
        async (tx, current) => {
          const row = (
            await tx.query(
              "SELECT c.*,c.expires_at>clock_timestamp() AS live,m.updated_at=c.membership_barrier AS barrier FROM telegram_codes c JOIN memberships m ON m.id=c.membership_id WHERE c.code_hash=$1 FOR UPDATE OF c",
              [hash],
            )
          ).rows[0];
          if (
            !row ||
            row.consumed_at ||
            !row.live ||
            !row.barrier ||
            row.issued_role !== current.role ||
            (row.kind === "private") !== (chat.type === "private") ||
            (row.kind === "group" && current.role === "agent")
          )
            throw new DomainError(409, "TELEGRAM_CODE_INVALID");
          const destinationHash = this.hash(chat.id);
          const existing = (
            await tx.query(
              "SELECT * FROM telegram_connections WHERE destination_hash=$1 AND kind=$2 AND revoked_at IS NULL AND (kind='group' OR membership_id=$3)",
              [destinationHash, row.kind, current.membershipId],
            )
          ).rows[0];
          if (
            existing &&
            existing.kind === "group" &&
            existing.membership_id !== current.membershipId
          )
            throw new DomainError(409, "TELEGRAM_GROUP_ALREADY_CONNECTED");
          let connection = existing;
          if (!connection) {
            const scope = {
              id: randomUUID(),
              workspace_id: current.workspaceId,
              membership_id: current.membershipId,
            };
            connection = (
              await tx.query(
                "INSERT INTO telegram_connections(id,workspace_id,membership_id,kind,chat_type,destination_hash,sealed)VALUES($1,$2,$3,$4,$5,$6,$7)RETURNING *",
                [
                  scope.id,
                  scope.workspace_id,
                  scope.membership_id,
                  row.kind,
                  chat.type,
                  destinationHash,
                  seal(chat.id, this.config.masterKey, scope),
                ],
              )
            ).rows[0];
          }
          await tx.query(
            "UPDATE telegram_codes SET consumed_at=now() WHERE id=$1",
            [row.id],
          );
          await audit(tx, current, "telegram.connected", connection.id);
          return safe(connection);
        },
        true,
      );
    } catch (error) {
      if (
        error instanceof DomainError &&
        ["NOT_FOUND", "MEMBERSHIP_CHANGED"].includes(error.code)
      )
        throw new DomainError(409, "TELEGRAM_CODE_INVALID");
      throw error;
    }
  }
  list(actor: Member) {
    return memberTx(this.pool, actor, async (tx, current) =>
      (
        await tx.query(
          "SELECT * FROM telegram_connections WHERE (kind='private' AND membership_id=$1) OR (kind='group' AND $2 IN('owner','admin')) ORDER BY created_at DESC LIMIT 100",
          [current.membershipId, current.role],
        )
      ).rows.map(safe),
    );
  }
  revoke(actor: Member, id: string) {
    assertNotificationId(id);
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        const row = (
          await tx.query(
            "SELECT * FROM telegram_connections WHERE id=$1 AND ((kind='private' AND membership_id=$2) OR (kind='group' AND $3 IN('owner','admin'))) FOR UPDATE",
            [id, current.membershipId, current.role],
          )
        ).rows[0];
        if (!row) throw new DomainError(404, "NOT_FOUND");
        const updated = (
          await tx.query(
            "UPDATE telegram_connections SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1 RETURNING *",
            [id],
          )
        ).rows[0];
        await audit(tx, current, "telegram.revoked", id);
        return safe(updated);
      },
      true,
    );
  }
}
