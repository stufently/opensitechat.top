import { afterAll, beforeAll, expect, test } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import {
  ScheduleService,
  DEFAULT_SCHEDULE,
  currentOrNextOpen,
} from "../../packages/domain/src/notifications/schedule.js";
import { migrate } from "../../packages/db/src/migrate.js";

const db = attachmentDatabase();
beforeAll(() => db.start());
afterAll(() => db.stop());
test("upgrade preserves legacy Sunday numbering and does not replace canonical schedule snapshots", async () => {
  const actor = (await db.member()).actor,
    sites = new WorkspacesService(db.pool);
  const legacy = await sites.createSite(actor, {
    name: "Legacy",
    origin: db.config.publicUrl,
  });
  const canonical = await sites.createSite(actor, {
    name: "Canonical",
    origin: db.config.publicUrl,
  });
  await new ScheduleService(db.pool).get(actor, canonical.id);
  const settings = {
    schedule: {
      timezone: "Europe/Berlin",
      intervals: [
        { day: 0, start: "10:00", end: "12:00" },
        { day: 1, start: "09:00", end: "17:00" },
      ],
    },
  };
  await db.root.query("UPDATE sites SET settings=$1 WHERE id=ANY($2::uuid[])", [
    settings,
    [legacy.id, canonical.id],
  ]);
  // Rehearse the old-data upgrade only in this disposable database.
  await db.root.query(
    "DELETE FROM schema_migrations WHERE version='0020-legacy-business-schedules.sql'",
  );
  await migrate(db.config.migrationUrl);
  const read = () =>
    db.root.query(
      "SELECT timezone,weekly,exceptions FROM business_schedules WHERE site_id=$1 ORDER BY version",
      [legacy.id],
    );
  expect((await read()).rows).toEqual([
    {
      timezone: "Europe/Berlin",
      weekly: [
        { day: 1, start: "09:00", end: "17:00" },
        { day: 7, start: "10:00", end: "12:00" },
      ],
      exceptions: [],
    },
  ]);
  expect(
    await new ScheduleService(db.pool).get(actor, canonical.id),
  ).toMatchObject({ ...DEFAULT_SCHEDULE, version: 1 });
  expect(
    (await db.root.query("SELECT timezone FROM sites WHERE id=$1", [legacy.id]))
      .rows[0].timezone,
  ).toBe("Europe/Berlin");
  await migrate(db.config.migrationUrl);
  expect((await read()).rows).toHaveLength(1);
});

test("legacy overlapping intervals are normalized without changing availability or overwriting a newer canonical version", async () => {
  const actor = (await db.member()).actor,
    sites = new WorkspacesService(db.pool),
    schedules = new ScheduleService(db.pool);
  const legacy = await sites.createSite(actor, {
    name: "Legacy overlap",
    origin: db.config.publicUrl,
  });
  const canonical = await sites.createSite(actor, {
    name: "Canonical newer",
    origin: db.config.publicUrl,
  });
  const initial = await schedules.get(actor, canonical.id);
  await schedules.save(actor, canonical.id, {
    expected_version: initial.version,
    timezone: "UTC",
    weekly: [{ day: 1, start: "12:00", end: "13:00" }],
    exceptions: [],
  });
  const settings = {
    schedule: {
      timezone: "UTC",
      intervals: [
        { day: 1, start: "09:00", end: "17:00" },
        { day: 1, start: "12:00", end: "18:00" },
        { day: 1, start: "13:00", end: "14:00" },
        { day: 1, start: "20:00", end: "22:00" },
      ],
    },
  };
  await db.root.query("UPDATE sites SET settings=$1 WHERE id=ANY($2::uuid[])", [
    settings,
    [legacy.id, canonical.id],
  ]);
  await db.root.query(
    "DELETE FROM schema_migrations WHERE version IN('0020-legacy-business-schedules.sql','0021-normalize-legacy-schedules.sql')",
  );
  await migrate(db.config.migrationUrl);
  const migrated = await schedules.get(actor, legacy.id);
  expect(migrated).toMatchObject({
    version: 2,
    timezone: "UTC",
    weekly: [
      { day: 1, start: "09:00", end: "18:00" },
      { day: 1, start: "20:00", end: "22:00" },
    ],
    exceptions: [],
  });
  expect(currentOrNextOpen("2026-10-12T17:30:00Z", migrated).toString()).toBe(
    "2026-10-12T17:30:00Z",
  );
  expect(currentOrNextOpen("2026-10-12T18:30:00Z", migrated).toString()).toBe(
    "2026-10-12T20:00:00Z",
  );
  expect(await schedules.get(actor, canonical.id)).toMatchObject({
    version: 2,
    weekly: [{ day: 1, start: "12:00", end: "13:00" }],
  });
  expect(
    (
      await db.root.query(
        "SELECT count(*)::int AS n FROM business_schedules WHERE site_id=$1",
        [legacy.id],
      )
    ).rows[0].n,
  ).toBe(2);
});
