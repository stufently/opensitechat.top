import { createHash } from "node:crypto";
import type { TenantTx } from "../../../db/src/tenant-transaction.js";
import type { AIProvider, AIProviderIdentity } from "../ports/ai-provider.js";
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
}
export const digest = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
export function pinnedIdentity(
  provider: AIProvider | undefined,
): AIProviderIdentity | null {
  const i = provider?.identity?.();
  if (
    !i ||
    [i.provider, i.model, i.prompt, i.retrieval, i.chunking].some(
      (v) =>
        typeof v !== "string" ||
        !v.trim() ||
        v.length > 200 ||
        /^(default|auto|unknown|latest)$/i.test(v),
    )
  )
    return null;
  return {
    provider: i.provider,
    model: i.model,
    prompt: i.prompt,
    retrieval: i.retrieval,
    chunking: i.chunking,
  };
}
export async function runtimeConfig(tx: TenantTx, siteId: string) {
  return (
    await tx.query(
      "SELECT a.provider,a.call_limit,s.default_locale FROM site_ai_settings a JOIN sites s ON s.id=a.site_id WHERE a.site_id=$1",
      [siteId],
    )
  ).rows[0];
}
export async function activationSnapshot(
  tx: TenantTx,
  siteId: string,
  identity: AIProviderIdentity | null,
) {
  const config = await runtimeConfig(tx, siteId);
  const versions = (
    await tx.query(
      "SELECT s.id,v.id AS version_id,v.content_hash FROM knowledge_sources s JOIN knowledge_source_versions v ON v.id=s.current_version_id AND v.source_id=s.id WHERE s.site_id=$1 AND s.published AND s.state='ready' AND v.state='ready' ORDER BY s.id,v.id",
      [siteId],
    )
  ).rows;
  return digest({ identity, config, versions });
}
interface ApprovalSettings {
  site_id: string;
  knowledge_version: number;
  approved_knowledge_version: number | null;
  approved_identity: AIProviderIdentity | null;
  approved_snapshot_sha256: string | null;
}
export async function approvalCurrent(
  tx: TenantTx,
  settings: ApprovalSettings,
  identity: AIProviderIdentity | null,
) {
  return Boolean(
    identity &&
      settings.approved_snapshot_sha256 &&
      settings.approved_knowledge_version === settings.knowledge_version &&
      digest(settings.approved_identity) === digest(identity) &&
      settings.approved_snapshot_sha256 ===
        (await activationSnapshot(tx, settings.site_id, identity)),
  );
}
