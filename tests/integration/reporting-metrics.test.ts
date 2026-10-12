import { expect, test } from "vitest";
import { validateReportFilters } from "../../packages/domain/src/reporting/metrics.js";
test("report range is strictly UTC, half open, and capped at 90 days", () => {
  expect(
    validateReportFilters({
      from: "2026-01-01T00:00:00Z",
      to: "2026-04-01T00:00:00Z",
    }).from,
  ).toBe("2026-01-01T00:00:00.000Z");
  for (const range of [
    { from: "2026-01-01T00:00:00Z", to: "2026-04-02T00:00:00Z" },
    { from: "2026-01-01T00:00:00Z", to: "2026-01-01T00:00:00Z" },
    { from: "2026-02-30T00:00:00Z", to: "2026-03-04T00:00:00Z" },
    { from: "2026-01-01T00:00:00+03:00", to: "2026-01-02T00:00:00Z" },
    { from: "2026-01-01", to: "2026-01-02" },
    { from: "invalid", to: "2026-01-02T00:00:00Z" },
  ])
    expect(() => validateReportFilters(range)).toThrow("INVALID_REPORT_RANGE");
});
