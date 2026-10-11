import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import { memberTx, audit } from "../workspaces/service.js";
import type { TenantTx } from "../../../db/src/tenant-transaction.js";
export async function ensureAISettings(tx: TenantTx, siteId: string) {
  const site = (
    await tx.query(
      "SELECT id,default_locale FROM sites WHERE id=$1 AND state='active'",
      [siteId],
    )
  ).rows[0];
  if (!site) throw new DomainError(404, "NOT_FOUND");
  await tx.query(
    "INSERT INTO site_ai_settings(workspace_id,site_id)VALUES($1,$2)ON CONFLICT DO NOTHING",
    [tx.workspaceId, siteId],
  );
  return site;
}
export class KnowledgeService {
  constructor(private pool: Pool) {}
  async get(actor: Member, siteId: string, id: string) {
    return memberTx(this.pool, actor, async (tx) => {
      const source = (
        await tx.query(
          "SELECT * FROM knowledge_sources WHERE site_id=$1 AND id=$2",
          [siteId, id],
        )
      ).rows[0];
      if (!source) throw new DomainError(404, "NOT_FOUND");
      return source;
    });
  }
  async list(actor: Member, siteId: string) {
    return memberTx(this.pool, actor, async (tx) => {
      await ensureAISettings(tx, siteId);
      return (
        await tx.query(
          "SELECT id,title,published,version,updated_at FROM knowledge_sources WHERE site_id=$1 ORDER BY updated_at DESC LIMIT 500",
          [siteId],
        )
      ).rows;
    });
  }
  async save(
    actor: Member,
    siteId: string,
    input: { title: string; body: string; published: boolean },
    id?: string,
    expected?: number,
  ) {
    if (
      !input.title.trim() ||
      [...input.title].length > 200 ||
      !input.body.trim() ||
      [...input.body].length > 100000
    )
      throw new DomainError(422, "INVALID_SOURCE");
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        requireRole(a, "admin");
        await ensureAISettings(tx, siteId);
        let old: any;
        if (id) {
          old = (
            await tx.query(
              "SELECT * FROM knowledge_sources WHERE id=$1 AND site_id=$2 FOR UPDATE",
              [id, siteId],
            )
          ).rows[0];
          if (!old) throw new DomainError(404, "NOT_FOUND");
          if (old.version !== expected)
            throw new DomainError(409, "VERSION_CONFLICT");
        }
        if (
          !old &&
          Number(
            (
              await tx.query(
                "SELECT count(*)FROM knowledge_sources WHERE site_id=$1",
                [siteId],
              )
            ).rows[0].count,
          ) >= 500
        )
          throw new DomainError(409, "SOURCE_LIMIT");
        const row = (
          await tx.query(
            id
              ? "UPDATE knowledge_sources SET title=$3,body=$4,published=$5,version=version+1,updated_at=now()WHERE workspace_id=$1 AND id=$6 AND site_id=$2 RETURNING *"
              : "INSERT INTO knowledge_sources(workspace_id,site_id,title,body,published)VALUES($1,$2,$3,$4,$5)RETURNING *",
            id
              ? [
                  tx.workspaceId,
                  siteId,
                  input.title,
                  input.body,
                  input.published,
                  id,
                ]
              : [
                  tx.workspaceId,
                  siteId,
                  input.title,
                  input.body,
                  input.published,
                ],
          )
        ).rows[0];
        await tx.query("DELETE FROM knowledge_chunks WHERE source_id=$1", [
          row.id,
        ]);
        if (row.published) {
          const points = [...row.body];
          for (
            let offset = 0, ordinal = 0;
            offset < points.length;
            offset += 3800, ordinal++
          )
            await tx.query(
              "INSERT INTO knowledge_chunks(workspace_id,site_id,source_id,source_version,ordinal,body)VALUES($1,$2,$3,$4,$5,$6)",
              [
                tx.workspaceId,
                siteId,
                row.id,
                row.version,
                ordinal,
                points.slice(offset, offset + 4000).join(""),
              ],
            );
        }
        if (old?.published || row.published)
          await tx.query(
            "UPDATE site_ai_settings SET knowledge_version=knowledge_version+1 WHERE site_id=$1",
            [siteId],
          );
        await audit(
          tx,
          a,
          row.published ? "knowledge.published" : "knowledge.saved",
          row.id,
        );
        return row;
      },
      true,
    );
  }
}
