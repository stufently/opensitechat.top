import { expect, test } from "vitest";
import {
  CLOUD_FREE,
  parseCanonicalBytes,
  quotaPolicy,
  SQL_BIGINT_MAX,
  utcMonth,
  usageLevel,
} from "../packages/domain/src/quotas/policy.js";

const RESOURCES = [
  "sites",
  "staff",
  "monthlyDialogs",
  "retentionDays",
  "storageBytes",
  "knowledgeSources",
  "knowledgeChunks",
] as const;

test("free SaaS limits are fixed and self-hosted limits stay null", () => {
  expect(CLOUD_FREE).toEqual({
    sites: 1,
    staff: 2,
    monthlyDialogs: 500,
    retentionDays: 90,
    storageBytes: 524288000,
    knowledgeSources: 50,
    knowledgeChunks: 8000,
  });
  const saas = quotaPolicy("saas");
  expect(saas).toEqual({ version: 1, mode: "saas", limits: CLOUD_FREE });
  expect(Object.isFrozen(saas)).toBe(true);
  expect(Object.isFrozen(saas.limits)).toBe(true);

  const selfhosted = quotaPolicy("selfhosted");
  expect(selfhosted.version).toBe(1);
  expect(selfhosted.mode).toBe("selfhosted");
  for (const name of RESOURCES) expect(selfhosted.limits[name]).toBeNull();
  expect(Object.isFrozen(selfhosted.limits)).toBe(true);

  expect(() => quotaPolicy("paid" as "saas")).toThrow(RangeError);
});

test("usage crosses warning at exactly 80 percent and exhausted at the cap", () => {
  expect(usageLevel({ used: 7n, limit: 10 })).toBe("normal");
  expect(usageLevel({ used: 8n, limit: 10 })).toBe("warning");
  expect(usageLevel({ used: 9n, limit: 10 })).toBe("warning");
  expect(usageLevel({ used: 10n, limit: 10 })).toBe("exhausted");
  expect(usageLevel({ used: 11n, limit: 10 })).toBe("exhausted");
  expect(usageLevel({ used: 500n, limit: null })).toBe("unlimited");
  expect(() => usageLevel({ used: -1n, limit: 10 })).toThrow(RangeError);
  expect(() => usageLevel({ used: 1n, limit: 0 })).toThrow(RangeError);
});

test("UTC months pad year 0000 and reject an unsupported year", () => {
  expect(utcMonth(new Date("0000-01-01T00:00:00.000Z"))).toBe("0000-01");
  expect(utcMonth(new Date("0000-12-31T23:59:59.000Z"))).toBe("0000-12");
  expect(utcMonth(new Date("2026-10-14T00:30:00.000Z"))).toBe("2026-10");
  expect(() => utcMonth(new Date(Number.NaN))).toThrow(RangeError);
  expect(() => utcMonth(new Date(Date.UTC(10000, 0, 1)))).toThrow(RangeError);
});

test("canonical byte strings reject non-decimal forms and the signed ceiling", () => {
  expect(parseCanonicalBytes("0")).toBe(0n);
  expect(parseCanonicalBytes(SQL_BIGINT_MAX.toString())).toBe(SQL_BIGINT_MAX);
  for (const value of ["01", "-1", "+1", "1.0", "1e2", "", " 1", "1 "]) {
    expect(() => parseCanonicalBytes(value)).toThrow(RangeError);
  }
  expect(() => parseCanonicalBytes((SQL_BIGINT_MAX + 1n).toString())).toThrow(
    RangeError,
  );
});
