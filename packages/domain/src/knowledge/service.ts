import { createHash } from "node:crypto";
import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import { memberTx, audit } from "../workspaces/service.js";
import type { TenantTx } from "../../../db/src/tenant-transaction.js";
import { retrieve, utf8Prefix, type KnowledgeLocale } from "./retrieval.js";
export type SourceInput = {
  title: string;
  body: string;
  kind?: "text" | "faq";
  locale?: KnowledgeLocale;
};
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
export async function lockKnowledgeSite(
  tx: TenantTx,
  actor: Member,
  siteId: string,
) {
  requireRole(actor, "admin");
  // memberTx takes the workspace lock before reading current membership.
  await tx.query(
    "SELECT id FROM memberships WHERE id=$1 AND state='active' FOR UPDATE",
    [actor.membershipId],
  );
  const site = (
    await tx.query(
      "SELECT id FROM sites WHERE id=$1 AND state='active' FOR UPDATE",
      [siteId],
    )
  ).rows[0];
  if (!site) throw new DomainError(404, "NOT_FOUND");
  await ensureAISettings(tx, siteId);
}
export async function knowledgeSource(
  tx: TenantTx,
  siteId: string,
  id: string,
  expected?: number,
) {
  const source = (
    await tx.query(
      "SELECT * FROM knowledge_sources WHERE site_id=$1 AND id=$2 AND state='ready' FOR UPDATE",
      [siteId, id],
    )
  ).rows[0];
  if (!source) throw new DomainError(404, "NOT_FOUND");
  if (expected !== undefined && source.version !== expected)
    throw new DomainError(409, "VERSION_CONFLICT");
  return source;
}
export function normalizeSource(input: SourceInput) {
  const title = input.title.trim();
  const body = input.body.replace(/\r\n?/g, "\n").normalize("NFC").trim();
  if (
    !title ||
    [...title].length > 200 ||
    !body ||
    Buffer.byteLength(body) > 102400 ||
    body.includes("\0") ||
    !["en", "ru", "simple"].includes(input.locale ?? "simple") ||
    !["text", "faq"].includes(input.kind ?? "text")
  )
    throw new DomainError(422, "INVALID_SOURCE");
  return {
    title,
    body,
    locale: input.locale ?? "simple",
    kind: input.kind ?? "text",
  };
}
export async function stageKnowledge(
  tx: TenantTx,
  actor: Member,
  siteId: string,
  input: SourceInput,
  id?: string,
  expected?: number,
) {
  const content = normalizeSource(input);
  if (id && expected === undefined)
    throw new DomainError(409, "VERSION_CONFLICT");
  const old = id ? await knowledgeSource(tx, siteId, id, expected) : undefined;
  if (
    !old &&
    Number(
      (
        await tx.query(
          "SELECT count(*) FROM knowledge_sources WHERE site_id=$1 AND state='ready'",
          [siteId],
        )
      ).rows[0].count,
    ) >= 500
  )
    throw new DomainError(409, "SOURCE_LIMIT");
  const source = (
    await tx.query(
      old
        ? "UPDATE knowledge_sources SET version=version+1,updated_at=now() WHERE id=$1 RETURNING *"
        : "INSERT INTO knowledge_sources(workspace_id,site_id,title,body,kind,locale) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
      old
        ? [id]
        : [
            tx.workspaceId,
            siteId,
            content.title,
            content.body,
            content.kind,
            content.locale,
          ],
    )
  ).rows[0];
  const version = (
    await tx.query(
      "INSERT INTO knowledge_source_versions(workspace_id,site_id,source_id,version,title,body,locale,content_hash,state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'indexing') RETURNING *",
      [
        tx.workspaceId,
        siteId,
        source.id,
        source.version,
        content.title,
        content.body,
        content.locale,
        createHash("sha256").update(content.body).digest("hex"),
      ],
    )
  ).rows[0];
  let rest = content.body,
    ordinal = 0;
  while (rest) {
    const body = utf8Prefix(rest, 3200);
    await tx.query(
      "INSERT INTO knowledge_chunks(workspace_id,site_id,source_id,source_version_id,source_version,ordinal,body,locale) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
      [
        tx.workspaceId,
        siteId,
        source.id,
        version.id,
        version.version,
        ordinal++,
        body,
        content.locale,
      ],
    );
    if (body.length === rest.length) break;
    // UTF8 budget uses a conservative four bytes per estimated token.
    const reversed = [...body].reverse().join("");
    const overlap = [...utf8Prefix(reversed, 320)].reverse().join("");
    rest = overlap + rest.slice(body.length);
  }
  await tx.query(
    "UPDATE knowledge_source_versions SET state='ready' WHERE id=$1",
    [version.id],
  );
  const updated = (
    await tx.query(
      "UPDATE knowledge_sources SET draft_version_id=$2,kind=$3 WHERE id=$1 RETURNING *",
      [source.id, version.id, content.kind],
    )
  ).rows[0];
  await audit(tx, actor, "knowledge.staged", source.id);
  return { source: updated, version: { ...version, state: "ready" } };
}
function requireExpected(expected: number) {
  if (!Number.isSafeInteger(expected) || expected < 1)
    throw new DomainError(409, "VERSION_CONFLICT");
}
async function publishKnowledge(
  tx: TenantTx,
  actor: Member,
  siteId: string,
  id: string,
  versionId: string,
  expected: number,
  increment = true,
) {
  requireExpected(expected);
  await knowledgeSource(tx, siteId, id, expected);
  const version = (
    await tx.query(
      "SELECT v.*,j.url FROM knowledge_source_versions v LEFT JOIN knowledge_import_jobs j ON j.candidate_version_id=v.id AND j.site_id=v.site_id AND j.source_id=v.source_id AND j.state='ready' WHERE v.site_id=$1 AND v.source_id=$2 AND v.id=$3 AND v.state='ready'",
      [siteId, id, versionId],
    )
  ).rows[0];
  if (!version) throw new DomainError(404, "NOT_FOUND");
  const source = (
    await tx.query(
      "UPDATE knowledge_sources SET title=$2,body=$3,locale=$4,published=true,current_version_id=$5,url=$7,version=version+$6,updated_at=now() WHERE id=$1 RETURNING *",
      [
        id,
        version.title,
        version.body,
        version.locale,
        versionId,
        increment ? 1 : 0,
        version.url ?? null,
      ],
    )
  ).rows[0];
  await tx.query(
    "UPDATE site_ai_settings SET knowledge_version=knowledge_version+1 WHERE site_id=$1",
    [siteId],
  );
  await audit(tx, actor, "knowledge.published", id);
  return source;
}
export class KnowledgeService {
  constructor(private pool: Pool) {}
  retrieve = retrieve;
  async get(actor: Member, siteId: string, id: string) {
    return memberTx(this.pool, actor, async (tx) => {
      const row = (
        await tx.query(
          "SELECT * FROM knowledge_sources WHERE site_id=$1 AND id=$2 AND state='ready'",
          [siteId, id],
        )
      ).rows[0];
      if (!row) throw new DomainError(404, "NOT_FOUND");
      return row;
    });
  }
  async list(actor: Member, siteId: string) {
    return memberTx(this.pool, actor, async (tx) => {
      await ensureAISettings(tx, siteId);
      return (
        await tx.query(
          "SELECT * FROM knowledge_sources WHERE site_id=$1 AND state='ready' ORDER BY updated_at DESC,id LIMIT 500",
          [siteId],
        )
      ).rows;
    });
  }
  async listArchived(actor: Member, siteId: string) {
    return memberTx(this.pool, actor, async (tx, a) => {
      requireRole(a, "admin");
      await ensureAISettings(tx, siteId);
      return (
        await tx.query(
          "SELECT id,title,version,updated_at FROM knowledge_sources WHERE site_id=$1 AND state='archived' ORDER BY updated_at DESC,id LIMIT 500",
          [siteId],
        )
      ).rows;
    });
  }
  async purgeArchived(
    actor: Member,
    siteId: string,
    id: string,
    expected: number,
  ) {
    requireExpected(expected);
    try {
      return await memberTx(
        this.pool,
        actor,
        async (tx, a) => {
          await lockKnowledgeSite(tx, a, siteId);
          const source = (
            await tx.query(
              "SELECT version,state,published FROM knowledge_sources WHERE site_id=$1 AND id=$2 FOR UPDATE",
              [siteId, id],
            )
          ).rows[0];
          if (!source) throw new DomainError(404, "NOT_FOUND");
          if (source.version !== expected)
            throw new DomainError(409, "VERSION_CONFLICT");
          if (source.state !== "archived" || source.published)
            throw new DomainError(409, "KNOWLEDGE_NOT_ARCHIVED");
          const referenced = (
            await tx.query(
              "SELECT EXISTS(SELECT 1 FROM ai_run_sources WHERE source_id=$1) OR EXISTS(SELECT 1 FROM knowledge_import_jobs WHERE source_id=$1) AS referenced",
              [id],
            )
          ).rows[0].referenced;
          if (referenced) throw new DomainError(409, "KNOWLEDGE_REFERENCED");
          await tx.query(
            "DELETE FROM knowledge_sources WHERE site_id=$1 AND id=$2",
            [siteId, id],
          );
          await audit(tx, a, "knowledge.purged", id);
          return { deleted: true as const };
        },
        true,
      );
    } catch (error) {
      // A concurrent provenance insert must still preserve its source via the FK.
      if ((error as { code?: string }).code === "23503")
        throw new DomainError(409, "KNOWLEDGE_REFERENCED");
      throw error;
    }
  }
  async stage(
    actor: Member,
    siteId: string,
    input: SourceInput,
    id?: string,
    expected?: number,
  ) {
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        await lockKnowledgeSite(tx, a, siteId);
        return stageKnowledge(tx, a, siteId, input, id, expected);
      },
      true,
    );
  }
  async versions(actor: Member, siteId: string, id: string) {
    return memberTx(this.pool, actor, async (tx, a) => {
      requireRole(a, "admin");
      await knowledgeSource(tx, siteId, id);
      return (
        await tx.query(
          "SELECT * FROM knowledge_source_versions WHERE site_id=$1 AND source_id=$2 ORDER BY version DESC",
          [siteId, id],
        )
      ).rows;
    });
  }
  async publish(
    actor: Member,
    siteId: string,
    id: string,
    versionId: string,
    expected: number,
  ) {
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        await lockKnowledgeSite(tx, a, siteId);
        return publishKnowledge(tx, a, siteId, id, versionId, expected);
      },
      true,
    );
  }
  async unpublish(actor: Member, siteId: string, id: string, expected: number) {
    requireExpected(expected);
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        await lockKnowledgeSite(tx, a, siteId);
        await knowledgeSource(tx, siteId, id, expected);
        const source = (
          await tx.query(
            "UPDATE knowledge_sources SET published=false,version=version+1,updated_at=now() WHERE id=$1 RETURNING *",
            [id],
          )
        ).rows[0];
        await tx.query(
          "UPDATE site_ai_settings SET knowledge_version=knowledge_version+1 WHERE site_id=$1",
          [siteId],
        );
        await audit(tx, a, "knowledge.unpublished", id);
        return source;
      },
      true,
    );
  }
  async remove(actor: Member, siteId: string, id: string, expected: number) {
    requireExpected(expected);
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        await lockKnowledgeSite(tx, a, siteId);
        await knowledgeSource(tx, siteId, id, expected);
        await tx.query(
          "UPDATE knowledge_sources SET published=false,state='archived',version=version+1,updated_at=now() WHERE id=$1",
          [id],
        );
        await tx.query(
          "UPDATE site_ai_settings SET knowledge_version=knowledge_version+1 WHERE site_id=$1",
          [siteId],
        );
        await audit(tx, a, "knowledge.removed", id);
        return { deleted: true as const };
      },
      true,
    );
  }
  async save(
    actor: Member,
    siteId: string,
    input: { title: string; body: string; published: boolean },
    id?: string,
    expected?: number,
  ) {
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        await lockKnowledgeSite(tx, a, siteId);
        const staged = await stageKnowledge(tx, a, siteId, input, id, expected);
        if (input.published)
          return publishKnowledge(
            tx,
            a,
            siteId,
            staged.source.id,
            staged.version.id,
            staged.source.version,
            false,
          );
        const source = (
          await tx.query(
            "UPDATE knowledge_sources SET title=$2,body=$3,locale=$4,published=false,updated_at=now() WHERE id=$1 RETURNING *",
            [
              staged.source.id,
              staged.version.title,
              staged.version.body,
              staged.version.locale,
            ],
          )
        ).rows[0];
        if (staged.source.published)
          await tx.query(
            "UPDATE site_ai_settings SET knowledge_version=knowledge_version+1 WHERE site_id=$1",
            [siteId],
          );
        await audit(tx, a, "knowledge.saved", source.id);
        return source;
      },
      true,
    );
  }
}
