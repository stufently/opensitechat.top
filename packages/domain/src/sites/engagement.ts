import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import { audit, memberTx } from "../workspaces/service.js";
export type Engagement = {
  starters: { label: string; text: string }[];
  invitation: {
    enabled: boolean;
    path_prefix: string;
    delay_seconds: number;
    text: string;
  } | null;
};
export const DEFAULT_ENGAGEMENT: Engagement = {
  starters: [],
  invitation: null,
};
function only(
  value: unknown,
  keys: string[],
): asserts value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !keys.includes(k))
  )
    throw new DomainError(422, "INVALID_ENGAGEMENT");
}
function text(value: unknown, max: number): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    [...value].length > max ||
    value.includes("\0")
  )
    throw new DomainError(422, "INVALID_ENGAGEMENT");
  return value.normalize("NFC");
}
export function validateEngagement(value: unknown): Engagement {
  only(value, ["starters", "invitation"]);
  if (!Array.isArray(value.starters) || value.starters.length > 3)
    throw new DomainError(422, "INVALID_ENGAGEMENT");
  const starters = value.starters.map((item) => {
    only(item, ["label", "text"]);
    return { label: text(item.label, 60), text: text(item.text, 8000) };
  });
  if (value.invitation === null) return { starters, invitation: null };
  only(value.invitation, ["enabled", "path_prefix", "delay_seconds", "text"]);
  const rule = value.invitation;
  if (
    typeof rule.enabled !== "boolean" ||
    typeof rule.path_prefix !== "string" ||
    rule.path_prefix.length > 2048 ||
    !rule.path_prefix.startsWith("/") ||
    rule.path_prefix.startsWith("//") ||
    /[?#\\]/.test(rule.path_prefix) ||
    [...rule.path_prefix].some(
      (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
    ) ||
    !Number.isInteger(rule.delay_seconds) ||
    Number(rule.delay_seconds) < 15 ||
    Number(rule.delay_seconds) > 120
  )
    throw new DomainError(422, "INVALID_ENGAGEMENT");
  return {
    starters,
    invitation: {
      enabled: rule.enabled,
      path_prefix: rule.path_prefix,
      delay_seconds: Number(rule.delay_seconds),
      text: text(rule.text, 240),
    },
  };
}
export class EngagementService {
  constructor(private pool: Pool) {}
  get(actor: Member, siteId: string) {
    return memberTx(this.pool, actor, async (tx, current) => {
      requireRole(current, "admin");
      const site = (
        await tx.query("SELECT id FROM sites WHERE id=$1 AND state='active'", [
          siteId,
        ])
      ).rows[0];
      if (!site) throw new DomainError(404, "NOT_FOUND");
      const row = (
        await tx.query(
          "SELECT version,settings FROM site_engagement WHERE site_id=$1",
          [siteId],
        )
      ).rows[0];
      return {
        version: row?.version ?? 0,
        settings: row?.settings ?? DEFAULT_ENGAGEMENT,
      };
    });
  }
  save(
    actor: Member,
    siteId: string,
    input: { expected_version: number; settings: Engagement },
  ) {
    only(input, ["expected_version", "settings"]);
    if (!Number.isInteger(input.expected_version) || input.expected_version < 0)
      throw new DomainError(422, "INVALID_ENGAGEMENT");
    const settings = validateEngagement(input.settings);
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        requireRole(current, "admin");
        const site = (
          await tx.query(
            "SELECT id FROM sites WHERE id=$1 AND state='active' FOR UPDATE",
            [siteId],
          )
        ).rows[0];
        if (!site) throw new DomainError(404, "NOT_FOUND");
        const prior = (
          await tx.query(
            "SELECT version FROM site_engagement WHERE site_id=$1",
            [siteId],
          )
        ).rows[0];
        if ((prior?.version ?? 0) !== input.expected_version)
          throw new DomainError(409, "VERSION_CONFLICT");
        const row = (
          await tx.query(
            "INSERT INTO site_engagement(workspace_id,site_id,settings)VALUES($1,$2,$3) ON CONFLICT(site_id)DO UPDATE SET settings=EXCLUDED.settings,version=site_engagement.version+1,updated_at=now() RETURNING version,settings",
            [tx.workspaceId, siteId, JSON.stringify(settings)],
          )
        ).rows[0];
        await audit(tx, current, "site.engagement_updated", siteId);
        return row as { version: number; settings: Engagement };
      },
      true,
    );
  }
}
