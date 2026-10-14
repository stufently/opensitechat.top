import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import { memberTx } from "../workspaces/service.js";
import {
  quotaPolicy,
  usageLevel,
  type ResourceName,
  type UsageLevel,
  type WorkspaceMode,
} from "./policy.js";

const RESOURCES = [
  "sites",
  "staff",
  "monthlyDialogs",
  "retentionDays",
  "storageBytes",
  "knowledgeSources",
  "knowledgeChunks",
] as const satisfies readonly ResourceName[];

export type QuotaUsage = {
  readonly mode: WorkspaceMode;
  readonly version: 1;
  readonly month: string;
  readonly limits: Readonly<Record<ResourceName, number | null>>;
  readonly used: Readonly<Record<ResourceName, string>>;
  readonly state: Readonly<Record<ResourceName, UsageLevel>>;
  readonly retentionPendingNotice?: {
    readonly days: string;
    readonly deleteAfter: string;
  };
};

function decimal(value: unknown): string {
  const text = typeof value === "string" ? value : String(value ?? "");
  if (!/^(0|[1-9][0-9]*)$/.test(text)) {
    throw new DomainError(503, "QUOTA_UNAVAILABLE");
  }
  return text;
}

export async function readQuotaUsage(
  pool: Pool,
  actor: Member,
): Promise<QuotaUsage> {
  return memberTx(
    pool,
    actor,
    async (tx, current) => {
      requireRole(current, "admin");
      const snap = (
        await tx.query<{ snap: Record<string, string> }>(
          "SELECT public.quota_usage_snapshot(NULL::uuid) AS snap",
        )
      ).rows[0]?.snap;
      const retention = (
        await tx.query<{
          retention_days: string | number;
          pending_retention_days: string | number | null;
          retention_delete_after: Date | string | null;
        }>(
          "SELECT retention_days, pending_retention_days, retention_delete_after FROM workspaces WHERE id=$1",
          [current.workspaceId],
        )
      ).rows[0];
      if (
        !snap ||
        !retention ||
        typeof snap.month !== "string" ||
        !/^\d{4}-(0[1-9]|1[0-2])$/.test(snap.month)
      )
        throw new DomainError(503, "QUOTA_UNAVAILABLE");
      const mode = snap.mode;
      if (mode !== "saas" && mode !== "selfhosted") {
        throw new DomainError(503, "QUOTA_UNAVAILABLE");
      }
      const policy = quotaPolicy(mode);
      const used = {
        sites: decimal(snap.sites),
        staff: decimal(snap.staff),
        monthlyDialogs: decimal(snap.monthlyDialogs),
        retentionDays: decimal(retention.retention_days),
        storageBytes: decimal(snap.storageBytes),
        knowledgeSources: decimal(snap.knowledgeSources),
        knowledgeChunks: decimal(snap.knowledgeChunks),
      } satisfies Record<ResourceName, string>;
      const state = Object.fromEntries(
        RESOURCES.map((name) => [
          name,
          usageLevel({
            used: BigInt(used[name]),
            limit: policy.limits[name],
          }),
        ]),
      ) as Record<ResourceName, UsageLevel>;
      const pending = retention.pending_retention_days;
      const notice =
        pending == null || retention.retention_delete_after == null
          ? undefined
          : {
              days: decimal(pending),
              deleteAfter: new Date(
                retention.retention_delete_after,
              ).toISOString(),
            };
      return {
        mode,
        version: 1 as const,
        month: snap.month,
        limits: policy.limits,
        used,
        state,
        ...(notice ? { retentionPendingNotice: notice } : {}),
      };
    },
    true,
  );
}
