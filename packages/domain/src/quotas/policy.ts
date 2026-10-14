// Eventual path: packages/domain/src/quotas/policy.ts
/**
 * Trusted-server quota snapshot. Callers pass a mode already read from
 * workspaces.mode. Nothing here admits work, counts rows, or talks to storage.
 */
export type ResourceName =
  | "sites"
  | "staff"
  | "monthlyDialogs"
  | "retentionDays"
  | "storageBytes"
  | "knowledgeSources"
  | "knowledgeChunks";

export type WorkspaceMode = "selfhosted" | "saas";

export type QuotaPolicy = {
  readonly version: 1;
  readonly mode: WorkspaceMode;
  readonly limits: Readonly<Record<ResourceName, number | null>>;
};

export type UsageLevel = "unlimited" | "normal" | "warning" | "exhausted";

export const CLOUD_FREE: Readonly<Record<ResourceName, number>> = Object.freeze(
  {
    sites: 1,
    staff: 2,
    monthlyDialogs: 500,
    retentionDays: 90,
    storageBytes: 524288000,
    knowledgeSources: 50,
    knowledgeChunks: 8000,
  },
);

const SELF_HOST: Record<ResourceName, null> = {
  sites: null,
  staff: null,
  monthlyDialogs: null,
  retentionDays: null,
  storageBytes: null,
  knowledgeSources: null,
  knowledgeChunks: null,
};

function freezeLimits(
  source: Record<ResourceName, number | null>,
): Readonly<Record<ResourceName, number | null>> {
  return Object.freeze({
    sites: source.sites,
    staff: source.staff,
    monthlyDialogs: source.monthlyDialogs,
    retentionDays: source.retentionDays,
    storageBytes: source.storageBytes,
    knowledgeSources: source.knowledgeSources,
    knowledgeChunks: source.knowledgeChunks,
  });
}

export function quotaPolicy(mode: WorkspaceMode): QuotaPolicy {
  if (mode === "saas") {
    return Object.freeze({
      version: 1,
      mode,
      limits: freezeLimits(CLOUD_FREE),
    });
  }
  if (mode === "selfhosted") {
    return Object.freeze({ version: 1, mode, limits: freezeLimits(SELF_HOST) });
  }
  throw new RangeError("workspace mode must be resolved by the trusted server");
}

export function usageLevel(input: {
  readonly used: bigint;
  readonly limit: number | null;
}): UsageLevel {
  if (typeof input.used !== "bigint" || input.used < 0n) {
    throw new RangeError("used must be a non-negative bigint");
  }
  if (input.limit === null) return "unlimited";
  if (!Number.isSafeInteger(input.limit) || input.limit <= 0) {
    throw new RangeError("limit must be a positive safe integer or null");
  }
  const cap = BigInt(input.limit);
  if (input.used >= cap) return "exhausted";
  if (input.used * 100n >= cap * 80n) return "warning";
  return "normal";
}

export function utcMonth(input: Date): string {
  const time = input instanceof Date ? input.getTime() : Number.NaN;
  if (Number.isNaN(time))
    throw new RangeError("utcMonth requires a valid Date");
  const year = input.getUTCFullYear();
  if (!Number.isInteger(year) || year < 0 || year > 9999) {
    throw new RangeError("utcMonth year is unsupported");
  }
  const month = input.getUTCMonth() + 1;
  const yearText = String(year).padStart(4, "0");
  const monthText = month < 10 ? `0${month}` : String(month);
  return `${yearText}-${monthText}`;
}

/** Seven-day same-conversation reopen. A later previous_id insert is new. */
export const DIALOG_REOPEN_MS = 7 * 24 * 60 * 60 * 1000;

export const SQL_BIGINT_MAX = 9223372036854775807n;

export function parseCanonicalBytes(value: string): bigint {
  if (typeof value !== "string" || !/^(0|[1-9]|[1-9][0-9]*)$/.test(value)) {
    throw new RangeError("byte string must be canonical non-negative decimal");
  }
  const parsed = BigInt(value);
  if (parsed > SQL_BIGINT_MAX)
    throw new RangeError("byte string exceeds signed bigint");
  return parsed;
}

export function reopenConsumesDialog(
  previousCreatedAt: Date,
  nextCreatedAt: Date,
): boolean {
  const previous = previousCreatedAt.getTime();
  const next = nextCreatedAt.getTime();
  if (Number.isNaN(previous) || Number.isNaN(next)) {
    throw new RangeError("reopen timestamps must be valid");
  }
  return next - previous > DIALOG_REOPEN_MS;
}
