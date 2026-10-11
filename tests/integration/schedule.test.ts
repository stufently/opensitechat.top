import { describe, expect, it } from "vitest";
import { Temporal } from "@js-temporal/polyfill";
import {
  addBusinessSeconds,
  businessSecondsBetween,
  validateSchedule,
  quietUntil,
  currentOrNextOpen,
  type BusinessSchedule,
} from "../../packages/domain/src/notifications/schedule.js";
function daily(
  timezone: string,
  start = "00:00",
  end = "24:00",
): BusinessSchedule {
  return {
    timezone,
    weekly: Array.from({ length: 7 }, (_, i) => ({ day: i + 1, start, end })),
    exceptions: [],
  };
}
describe("business schedule real UTC intervals", () => {
  it("counts repeated hours and skips missing hours in Berlin and New York", () => {
    for (const [zone, spring, fall] of [
      ["Europe/Berlin", "2026-03-29", "2026-10-25"],
      ["America/New_York", "2026-03-08", "2026-11-01"],
    ]) {
      const bounds = (day: string) =>
        [
          Temporal.PlainDate.from(day).toZonedDateTime(zone!).toInstant(),
          Temporal.PlainDate.from(day)
            .add({ days: 1 })
            .toZonedDateTime(zone!)
            .toInstant(),
        ] as const;
      expect(businessSecondsBetween(...bounds(spring!), daily(zone!))).toBe(
        23 * 3600,
      );
      expect(businessSecondsBetween(...bounds(fall!), daily(zone!))).toBe(
        25 * 3600,
      );
    }
    expect(
      businessSecondsBetween(
        "2026-11-01T00:00Z",
        "2026-11-02T00:00Z",
        daily("America/New_York", "01:30", "02:30"),
      ),
    ).toBe(90 * 60);
    expect(
      businessSecondsBetween(
        "2026-03-29T00:00Z",
        "2026-03-30T00:00Z",
        daily("Europe/Berlin", "02:00", "03:00"),
      ),
    ).toBe(0);
  });
  it("adds across weekly closures and explicit closed/date overrides", () => {
    const schedule: BusinessSchedule = {
      timezone: "UTC",
      weekly: [{ day: 1, start: "09:00", end: "17:00" }],
      exceptions: [
        { date: "2026-10-12", intervals: [] },
        { date: "2026-10-13", intervals: [{ start: "10:00", end: "11:00" }] },
      ],
    };
    expect(
      addBusinessSeconds("2026-10-11T00:00Z", schedule, 3600).toString(),
    ).toBe("2026-10-13T11:00:00Z");
    expect(currentOrNextOpen("2026-10-11T00:00Z", schedule).toString()).toBe(
      "2026-10-13T10:00:00Z",
    );
    expect(
      addBusinessSeconds("2026-10-11T00:00Z", schedule, 0).toString(),
    ).toBe("2026-10-11T00:00:00Z");
  });
  it("rejects invalid timezone/date/time/overlap and bounded no-opening horizon", () => {
    for (const s of [
      daily("Mars/Base"),
      daily("UTC", "24:00", "24:00"),
      daily("UTC", "17:00", "09:00"),
      { ...daily("UTC"), exceptions: [{ date: "2026-02-30", intervals: [] }] },
      {
        ...daily("UTC"),
        weekly: [
          { day: 1, start: "09:00", end: "12:00" },
          { day: 1, start: "11:00", end: "14:00" },
        ],
      },
    ])
      expect(() => validateSchedule(s)).toThrow();
    expect(() =>
      addBusinessSeconds(
        "2026-01-01T00:00Z",
        { timezone: "UTC", weekly: [], exceptions: [] },
        1,
      ),
    ).toThrow("NO_OPENING");
  });
});
it("adds through partial repeated hour and exception missing-hour interval with exact UTC endpoint", () => {
  const partial = daily("America/New_York", "01:30", "02:30");
  expect(
    addBusinessSeconds("2026-11-01T00:00Z", partial, 90 * 60).toString(),
  ).toBe("2026-11-01T07:30:00Z");
  const skipped: BusinessSchedule = {
    timezone: "Europe/Berlin",
    weekly: [],
    exceptions: [
      { date: "2026-03-29", intervals: [{ start: "02:00", end: "03:00" }] },
      { date: "2026-03-30", intervals: [{ start: "09:00", end: "10:00" }] },
    ],
  };
  expect(
    addBusinessSeconds("2026-03-29T00:00Z", skipped, 3600).toString(),
  ).toBe("2026-03-30T08:00:00Z");
});

it("quiet hours handle midnight and both DST folds without invented local time", () => {
  expect(
    quietUntil("2026-10-11T23:00Z", {
      timezone: "UTC",
      start: "22:00",
      end: "06:00",
    })?.toString(),
  ).toBe("2026-10-12T06:00:00Z");
  expect(
    quietUntil("2026-11-01T05:45Z", {
      timezone: "America/New_York",
      start: "01:30",
      end: "02:30",
    })?.toString(),
  ).toBe("2026-11-01T06:00:00Z");
  expect(
    quietUntil("2026-11-01T06:45Z", {
      timezone: "America/New_York",
      start: "01:30",
      end: "02:30",
    })?.toString(),
  ).toBe("2026-11-01T07:30:00Z");
  expect(
    quietUntil("2026-03-29T01:30Z", {
      timezone: "Europe/Berlin",
      start: "02:00",
      end: "03:00",
    }),
  ).toBeNull();
});
