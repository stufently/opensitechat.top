import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import type { TenantTx } from "../../../db/src/tenant-transaction.js";
import { memberTx, audit } from "../workspaces/service.js";
import {
  sealIdentitySecret,
  openIdentitySecret,
} from "../identity/assertions.js";
export type CredentialProjection = {
  id: string;
  provider: string;
  type: "api_key";
  configured: true;
  last_four: string;
  version: number;
  rotated_at: Date;
};
export type CredentialInput = {
  id?: string;
  provider: string;
  type: "api_key";
  secret: string;
  expected_version?: number;
};
function id(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  )
    throw new DomainError(422, "INVALID_ID");
}
function version(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new DomainError(422, "INVALID_VERSION");
}
const contentAAD = (row: any) =>
  JSON.stringify([
    "ai.credentials",
    row.workspace_id,
    row.id,
    row.provider,
    row.type,
  ]);
const keyAAD = (row: any) =>
  JSON.stringify([
    "ai.credentials.key",
    row.workspace_id,
    row.id,
    row.master_key_version,
  ]);
function projection(row: any): CredentialProjection {
  return {
    id: row.id,
    provider: row.provider,
    type: row.type,
    configured: true,
    last_four: row.last_four,
    version: row.version,
    rotated_at: row.rotated_at,
  };
}
export class CredentialsService {
  private keys: ReadonlyMap<number, string>;
  constructor(
    private pool: Pool,
    masterKeys: ReadonlyMap<number, string>,
    private activeMasterKeyVersion: number,
  ) {
    this.keys = new Map(masterKeys);
    if (
      !Number.isSafeInteger(activeMasterKeyVersion) ||
      !this.keys.has(activeMasterKeyVersion) ||
      [...this.keys].some(
        ([v, k]) =>
          !Number.isSafeInteger(v) ||
          v < 1 ||
          typeof k !== "string" ||
          !/^[0-9a-f]{64}$/i.test(k),
      )
    )
      throw new DomainError(503, "CREDENTIAL_UNAVAILABLE");
  }
  private dek(row: any) {
    try {
      const master = this.keys.get(row.master_key_version);
      if (!master) throw new Error();
      const key = openIdentitySecret(row.wrapped_key, master, keyAAD(row));
      if (!/^[0-9a-f]{64}$/.test(key)) throw new Error();
      return key;
    } catch {
      throw new DomainError(503, "CREDENTIAL_UNAVAILABLE");
    }
  }
  private plaintext(row: any) {
    try {
      return openIdentitySecret(row.ciphertext, this.dek(row), contentAAD(row));
    } catch {
      throw new DomainError(503, "CREDENTIAL_UNAVAILABLE");
    }
  }
  async list(actor: Member): Promise<CredentialProjection[]> {
    return memberTx(this.pool, actor, async (tx, current) => {
      requireRole(current, "admin");
      return (
        await tx.query(
          "SELECT id,provider,type,last_four,version,rotated_at FROM ai_credentials ORDER BY rotated_at,id",
        )
      ).rows.map(projection);
    });
  }
  async put(
    actor: Member,
    input: CredentialInput,
  ): Promise<CredentialProjection> {
    if (
      !input ||
      typeof input.provider !== "string" ||
      !/^[a-zA-Z0-9._:/-]{1,120}$/.test(input.provider) ||
      input.type !== "api_key" ||
      typeof input.secret !== "string" ||
      input.secret.length < 1 ||
      Buffer.byteLength(input.secret) > 4096 ||
      [...input.secret].some(
        (c) => c.codePointAt(0)! < 32 || c.codePointAt(0) === 127,
      )
    )
      throw new DomainError(422, "INVALID_CREDENTIAL");
    if (input.id) {
      id(input.id);
      version(input.expected_version);
    }
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        requireRole(current, "admin");
        let previous: any;
        if (input.id) {
          previous = (
            await tx.query(
              "SELECT * FROM ai_credentials WHERE id=$1 FOR UPDATE",
              [input.id],
            )
          ).rows[0];
          if (!previous) throw new DomainError(404, "NOT_FOUND");
          if (previous.version !== input.expected_version)
            throw new DomainError(409, "VERSION_CONFLICT");
        }
        const row = {
            workspace_id: tx.workspaceId,
            id: input.id ?? randomUUID(),
            provider: input.provider,
            type: input.type,
            master_key_version: this.activeMasterKeyVersion,
          },
          key = randomBytes(32).toString("hex"),
          ciphertext = sealIdentitySecret(input.secret, key, contentAAD(row)),
          wrapped = sealIdentitySecret(
            key,
            this.keys.get(this.activeMasterKeyVersion)!,
            keyAAD(row),
          ),
          last = [...input.secret].slice(-4).join("");
        const result = previous
          ? (
              await tx.query(
                "UPDATE ai_credentials SET provider=$2,type=$3,ciphertext=$4,wrapped_key=$5,master_key_version=$6,last_four=$7,version=version+1,rotated_at=now()WHERE id=$1 RETURNING *",
                [
                  row.id,
                  row.provider,
                  row.type,
                  ciphertext,
                  wrapped,
                  row.master_key_version,
                  last,
                ],
              )
            ).rows[0]
          : (
              await tx.query(
                "INSERT INTO ai_credentials(workspace_id,id,provider,type,ciphertext,wrapped_key,master_key_version,last_four)VALUES($1,$2,$3,$4,$5,$6,$7,$8)RETURNING *",
                [
                  row.workspace_id,
                  row.id,
                  row.provider,
                  row.type,
                  ciphertext,
                  wrapped,
                  row.master_key_version,
                  last,
                ],
              )
            ).rows[0];
        await audit(tx, current, "ai.credential.configured", row.id);
        return projection(result);
      },
      true,
    );
  }
  async open(
    tx: TenantTx,
    credentialId: string,
    expectedVersion?: number,
  ): Promise<string> {
    id(credentialId);
    if (expectedVersion !== undefined) version(expectedVersion);
    const row = (
      await tx.query(
        "SELECT c.* FROM ai_credentials c JOIN workspaces w ON w.id=c.workspace_id WHERE c.id=$1 AND w.lifecycle='active'",
        [credentialId],
      )
    ).rows[0];
    if (!row) throw new DomainError(404, "NOT_FOUND");
    if (expectedVersion !== undefined && expectedVersion !== row.version)
      throw new DomainError(409, "VERSION_CONFLICT");
    return this.plaintext(row);
  }
  async rotate(
    actor: Member,
    credentialId: string,
    expectedVersion: number,
  ): Promise<CredentialProjection> {
    id(credentialId);
    version(expectedVersion);
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        requireRole(current, "admin");
        const row = (
          await tx.query(
            "SELECT * FROM ai_credentials WHERE id=$1 FOR UPDATE",
            [credentialId],
          )
        ).rows[0];
        if (!row) throw new DomainError(404, "NOT_FOUND");
        if (row.version !== expectedVersion)
          throw new DomainError(409, "VERSION_CONFLICT");
        this.plaintext(row);
        const key = this.dek(row);
        const next = {
            ...row,
            master_key_version: this.activeMasterKeyVersion,
          },
          wrapped = sealIdentitySecret(
            key,
            this.keys.get(this.activeMasterKeyVersion)!,
            keyAAD(next),
          );
        const result = (
          await tx.query(
            "UPDATE ai_credentials SET wrapped_key=$2,master_key_version=$3,version=version+1,rotated_at=now()WHERE id=$1 RETURNING *",
            [credentialId, wrapped, this.activeMasterKeyVersion],
          )
        ).rows[0];
        await audit(tx, current, "ai.credential.rotated", credentialId);
        return projection(result);
      },
      true,
    );
  }
  async remove(
    actor: Member,
    credentialId: string,
    expectedVersion: number,
  ): Promise<void> {
    id(credentialId);
    version(expectedVersion);
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        requireRole(current, "admin");
        const row = (
          await tx.query(
            "SELECT version FROM ai_credentials WHERE id=$1 FOR UPDATE",
            [credentialId],
          )
        ).rows[0];
        if (!row) throw new DomainError(404, "NOT_FOUND");
        if (row.version !== expectedVersion)
          throw new DomainError(409, "VERSION_CONFLICT");
        await tx.query("DELETE FROM ai_credentials WHERE id=$1", [
          credentialId,
        ]);
        await audit(tx, current, "ai.credential.removed", credentialId);
      },
      true,
    );
  }
}
