import { Temporal } from "@js-temporal/polyfill";
import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import { memberTx, audit } from "../workspaces/service.js";
export type BusinessInterval = { start: string; end: string };
export type BusinessSchedule = {
  timezone: string;
  weekly: Array<BusinessInterval & { day: number }>;
  exceptions: Array<{ date: string; intervals: BusinessInterval[] }>;
};
export type QuietHours = { timezone: string; start: string; end: string };
const HORIZON = 3660;
function invalid(): never {
  throw new DomainError(422, "INVALID_SCHEDULE");
}
export function validateTimezone(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length > 100 || /^[+-]/.test(value))
    invalid();
  try {
    Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(value);
  } catch {
    invalid();
  }
}
function minute(value: unknown, end = false): number {
  if (end && value === "24:00") return 1440;
  if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value))
    return invalid();
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}
function intervals(values: unknown): asserts values is BusinessInterval[] {
  if (!Array.isArray(values) || values.length > 48) invalid();
  let previous = -1;
  for (const row of [...values].sort((a, b) =>
    String(a?.start).localeCompare(String(b?.start)),
  )) {
    if (!row || typeof row !== "object") invalid();
    const start = minute(row.start),
      end = minute(row.end, true);
    if (start >= end || start < previous) invalid();
    previous = end;
  }
}
export function validateSchedule(value: unknown): BusinessSchedule {
  if (!value || typeof value !== "object") return invalid();
  const s = value as BusinessSchedule;
  validateTimezone(s.timezone);
  if (
    !Array.isArray(s.weekly) ||
    s.weekly.length > 336 ||
    !Array.isArray(s.exceptions) ||
    s.exceptions.length > 4000
  )
    invalid();
  for (const row of s.weekly)
    if (!row || !Number.isInteger(row.day) || row.day < 1 || row.day > 7)
      invalid();
  for (let day = 1; day <= 7; day++)
    intervals(s.weekly.filter((r) => r.day === day));
  const dates = new Set<string>();
  for (const row of s.exceptions) {
    if (
      !row ||
      typeof row.date !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(row.date) ||
      dates.has(row.date)
    )
      invalid();
    try {
      if (Temporal.PlainDate.from(row.date).toString() !== row.date) invalid();
    } catch {
      invalid();
    }
    dates.add(row.date);
    intervals(row.intervals);
  }
  return {
    timezone: s.timezone,
    weekly: s.weekly.map((r) => ({ day: r.day, start: r.start, end: r.end })),
    exceptions: s.exceptions.map((r) => ({
      date: r.date,
      intervals: r.intervals.map((i) => ({ start: i.start, end: i.end })),
    })),
  };
}
export const DEFAULT_SCHEDULE: BusinessSchedule = {
  timezone: "UTC",
  weekly: Array.from({ length: 7 }, (_, i) => ({
    day: i + 1,
    start: "00:00",
    end: "24:00",
  })),
  exceptions: [],
};
/** Map local intervals separately over each constant UTC-offset segment. This avoids including a forbidden part of a repeated hour. */
export function utcIntervals(
  date: Temporal.PlainDate,
  timezone: string,
  values: BusinessInterval[],
): Array<[Temporal.Instant, Temporal.Instant]> {
  const start = date.toZonedDateTime(timezone),
    end = date.add({ days: 1 }).toZonedDateTime(timezone).toInstant(),
    nominal = date.toZonedDateTime("UTC").epochNanoseconds;
  const result: Array<[Temporal.Instant, Temporal.Instant]> = [];
  let cursor = start;
  while (Temporal.Instant.compare(cursor.toInstant(), end) < 0) {
    const transition = cursor.getTimeZoneTransition("next")?.toInstant();
    const stop =
      transition && Temporal.Instant.compare(transition, end) < 0
        ? transition
        : end;
    const offset = BigInt(cursor.offsetNanoseconds);
    for (const row of values) {
      const from =
          nominal + BigInt(minute(row.start)) * 60_000_000_000n - offset,
        to = nominal + BigInt(minute(row.end, true)) * 60_000_000_000n - offset;
      const lo =
          from > cursor.epochNanoseconds ? from : cursor.epochNanoseconds,
        hi = to < stop.epochNanoseconds ? to : stop.epochNanoseconds;
      if (lo < hi)
        result.push([
          Temporal.Instant.fromEpochNanoseconds(lo),
          Temporal.Instant.fromEpochNanoseconds(hi),
        ]);
    }
    cursor = stop.toZonedDateTimeISO(timezone);
  }
  return result.sort((a, b) => Temporal.Instant.compare(a[0], b[0]));
}
function forDate(date: Temporal.PlainDate, s: BusinessSchedule) {
  return utcIntervals(
    date,
    s.timezone,
    s.exceptions.find((r) => r.date === date.toString())?.intervals ??
      s.weekly.filter((r) => r.day === date.dayOfWeek),
  );
}
function instant(value: string | Temporal.Instant) {
  try {
    return Temporal.Instant.from(value);
  } catch {
    throw new DomainError(422, "INVALID_INSTANT");
  }
}
export function addBusinessSeconds(
  start: string | Temporal.Instant,
  schedule: BusinessSchedule,
  seconds: number,
): Temporal.Instant {
  const s = validateSchedule(schedule),
    from = instant(start);
  if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > 3660 * 86400)
    throw new DomainError(422, "INVALID_DURATION");
  if (seconds === 0) return from;
  let remaining = BigInt(seconds) * 1_000_000_000n,
    date = from.toZonedDateTimeISO(s.timezone).toPlainDate();
  for (let day = 0; day < HORIZON; day++, date = date.add({ days: 1 }))
    for (const [a, b] of forDate(date, s)) {
      const lo =
        a.epochNanoseconds > from.epochNanoseconds
          ? a.epochNanoseconds
          : from.epochNanoseconds;
      if (lo >= b.epochNanoseconds) continue;
      const amount = b.epochNanoseconds - lo;
      if (remaining <= amount)
        return Temporal.Instant.fromEpochNanoseconds(lo + remaining);
      remaining -= amount;
    }
  throw new DomainError(422, "NO_OPENING");
}
export function currentOrNextOpen(
  start: string | Temporal.Instant,
  schedule: BusinessSchedule,
): Temporal.Instant {
  const s = validateSchedule(schedule),
    from = instant(start);
  let date = from.toZonedDateTimeISO(s.timezone).toPlainDate();
  for (let day = 0; day < HORIZON; day++, date = date.add({ days: 1 }))
    for (const [a, b] of forDate(date, s))
      if (Temporal.Instant.compare(b, from) > 0)
        return Temporal.Instant.compare(a, from) > 0 ? a : from;
  throw new DomainError(422, "NO_OPENING");
}
export function businessSecondsBetween(
  start: string | Temporal.Instant,
  end: string | Temporal.Instant,
  schedule: BusinessSchedule,
): number {
  const s = validateSchedule(schedule),
    from = instant(start),
    until = instant(end);
  if (Temporal.Instant.compare(until, from) < 0)
    throw new DomainError(422, "INVALID_DURATION");
  let date = from.toZonedDateTimeISO(s.timezone).toPlainDate(),
    total = 0n;
  for (let day = 0; day <= HORIZON; day++, date = date.add({ days: 1 })) {
    if (
      Temporal.Instant.compare(
        date.toZonedDateTime(s.timezone).toInstant(),
        until,
      ) >= 0
    )
      return Number(total) / 1e9;
    for (const [a, b] of forDate(date, s)) {
      const lo =
          a.epochNanoseconds > from.epochNanoseconds
            ? a.epochNanoseconds
            : from.epochNanoseconds,
        hi =
          b.epochNanoseconds < until.epochNanoseconds
            ? b.epochNanoseconds
            : until.epochNanoseconds;
      if (hi > lo) total += hi - lo;
    }
  }
  throw new DomainError(422, "NO_OPENING");
}
export function validateQuietHours(value: unknown): QuietHours | null {
  if (value === null) return null;
  if (!value || typeof value !== "object") invalid();
  const q = value as QuietHours;
  validateTimezone(q.timezone);
  if (minute(q.start) === minute(q.end))
    throw new DomainError(422, "INVALID_QUIET_HOURS");
  return { timezone: q.timezone, start: q.start, end: q.end };
}
export function quietUntil(
  start: string | Temporal.Instant,
  quiet: QuietHours | null,
): Temporal.Instant | null {
  if (!quiet) return null;
  const q = validateQuietHours(quiet)!,
    from = instant(start),
    date = from.toZonedDateTimeISO(q.timezone).toPlainDate(),
    cross = minute(q.start) > minute(q.end);
  for (const d of [date.subtract({ days: 1 }), date]) {
    const spans = cross
      ? [
          ...utcIntervals(d, q.timezone, [{ start: q.start, end: "24:00" }]),
          ...utcIntervals(d.add({ days: 1 }), q.timezone, [
            { start: "00:00", end: q.end },
          ]),
        ]
      : utcIntervals(d, q.timezone, [q]);
    // Adjacent UTC segments belong to the same quiet interval, including midnight and timezone transitions.
    const merged: Array<[Temporal.Instant, Temporal.Instant]> = [];
    for (const [a, b] of spans.sort((a, b) =>
      Temporal.Instant.compare(a[0], b[0]),
    )) {
      const prev = merged.at(-1);
      if (prev && Temporal.Instant.compare(prev[1], a) === 0) prev[1] = b;
      else merged.push([a, b]);
    }
    for (const [a, b] of merged)
      if (
        Temporal.Instant.compare(a, from) <= 0 &&
        Temporal.Instant.compare(from, b) < 0
      )
        return b;
  }
  return null;
}
export class ScheduleService {
  constructor(private pool: Pool) {}
  async get(actor: Member, siteId: string) {
    return memberTx(this.pool, actor, async (tx) => {
      const site = (
        await tx.query(
          "SELECT id FROM sites WHERE id=$1 AND state='active' FOR UPDATE",
          [siteId],
        )
      ).rows[0];
      if (!site) throw new DomainError(404, "NOT_FOUND");
      let row = (
        await tx.query(
          "SELECT site_id,version,timezone,weekly,exceptions FROM business_schedules WHERE site_id=$1 ORDER BY version DESC LIMIT 1",
          [siteId],
        )
      ).rows[0];
      if (!row) {
        row = (
          await tx.query(
            "INSERT INTO business_schedules(workspace_id,site_id,version,timezone,weekly,exceptions)VALUES($1,$2,1,$3,$4,$5)RETURNING site_id,version,timezone,weekly,exceptions",
            [
              actor.workspaceId,
              siteId,
              DEFAULT_SCHEDULE.timezone,
              JSON.stringify(DEFAULT_SCHEDULE.weekly),
              "[]",
            ],
          )
        ).rows[0];
        await tx.query("UPDATE sites SET timezone='UTC' WHERE id=$1", [siteId]);
      }
      return row as BusinessSchedule & { site_id: string; version: number };
    });
  }
  async save(
    actor: Member,
    siteId: string,
    input: BusinessSchedule & { expected_version: number },
  ) {
    const s = validateSchedule(input);
    await this.get(actor, siteId);
    return memberTx(this.pool, actor, async (tx, current) => {
      requireRole(current, "admin");
      if (
        !(
          await tx.query(
            "SELECT id FROM sites WHERE id=$1 AND state='active' FOR UPDATE",
            [siteId],
          )
        ).rows[0]
      )
        throw new DomainError(404, "NOT_FOUND");
      const prior = (
        await tx.query(
          "SELECT max(version)AS version FROM business_schedules WHERE site_id=$1",
          [siteId],
        )
      ).rows[0].version;
      if (prior !== input.expected_version)
        throw new DomainError(409, "VERSION_CONFLICT", {
          current_version: prior,
        });
      const row = (
        await tx.query(
          "INSERT INTO business_schedules(workspace_id,site_id,version,timezone,weekly,exceptions)VALUES($1,$2,$3,$4,$5,$6)RETURNING site_id,version,timezone,weekly,exceptions",
          [
            actor.workspaceId,
            siteId,
            prior + 1,
            s.timezone,
            JSON.stringify(s.weekly),
            JSON.stringify(s.exceptions),
          ],
        )
      ).rows[0];
      await tx.query("UPDATE sites SET timezone=$2 WHERE id=$1", [
        siteId,
        s.timezone,
      ]);
      await audit(tx, current, "schedule.updated", siteId);
      return row as BusinessSchedule & { site_id: string; version: number };
    });
  }
}
