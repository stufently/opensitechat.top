import type { TenantTx } from "../../../db/src/tenant-transaction.js";
export type KnowledgeLocale = "en" | "ru" | "simple";
export type RetrievedChunk = {
  id: string;
  source_id: string;
  source_version_id: string;
  source_version: number;
  title: string;
  text: string;
};
export function utf8Prefix(text: string, bytes: number): string {
  let used = 0,
    result = "";
  for (const point of text) {
    const size = Buffer.byteLength(point);
    if (used + size > bytes) break;
    used += size;
    result += point;
  }
  return result;
}
export async function retrieve(
  tx: TenantTx,
  siteId: string,
  question: string,
  _locale: KnowledgeLocale,
): Promise<RetrievedChunk[]> {
  // Materialize eligibility before ranking; source locale selects stemming.
  const rows = (
    await tx.query(
      `WITH eligible AS MATERIALIZED (
    SELECT c.*,v.title FROM knowledge_chunks c
    JOIN knowledge_sources s ON s.workspace_id=c.workspace_id AND s.site_id=c.site_id AND s.id=c.source_id AND s.current_version_id=c.source_version_id
    JOIN knowledge_source_versions v ON v.workspace_id=c.workspace_id AND v.site_id=c.site_id AND v.id=c.source_version_id AND v.source_id=c.source_id
    JOIN sites site ON site.workspace_id=s.workspace_id AND site.id=s.site_id
    JOIN workspaces w ON w.id=s.workspace_id
    WHERE c.workspace_id=$1 AND c.site_id=$2 AND s.published AND s.state='ready' AND v.state='ready' AND site.state='active' AND w.lifecycle='active'
  ), matched AS (
    SELECT *,replace(plainto_tsquery(CASE locale WHEN 'en' THEN 'english'::regconfig WHEN 'ru' THEN 'russian'::regconfig ELSE 'simple'::regconfig END,$3)::text,' & ',' | ')::tsquery AS q FROM eligible
  ) SELECT id,source_id,source_version_id,source_version,title,body AS text FROM matched
    WHERE search @@ q ORDER BY ts_rank_cd(search,q) DESC,source_id,ordinal,id LIMIT 20`,
      [tx.workspaceId, siteId, utf8Prefix(question, 8000)],
    )
  ).rows as RetrievedChunk[];
  const result: RetrievedChunk[] = [];
  let budget = 19200;
  for (const row of rows) {
    const text = utf8Prefix(row.text, 5000);
    const bytes = Buffer.byteLength(text);
    if (!bytes || bytes > budget) continue;
    result.push({ ...row, text });
    budget -= bytes;
    if (result.length === 6) break;
  }
  return result;
}
