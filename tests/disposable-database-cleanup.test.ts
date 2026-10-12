import { expect, test, vi } from "vitest";
import { attachmentDatabase } from "./fixtures/attachment-database.js";

const control = vi.hoisted(() => ({
  count: 0,
  calls: [] as string[],
  endings: [] as (() => Promise<void>)[],
}));
vi.mock("pg", async (original) => {
  const module = await original<typeof import("pg")>();
  return {
    ...module,
    Pool: class {
      private index = control.count++;
      async query(sql: string) {
        control.calls.push(`${this.index}:${sql}`);
        return { rows: [] };
      }
      end() {
        control.calls.push(`end:${this.index}`);
        return control.endings[this.index]!();
      }
    },
  };
});
vi.mock("../packages/db/src/migrate.js", () => ({ migrate: async () => {} }));

test("a failed pool close still drains other pools and drops only its disposable database", async () => {
  let release: () => void = () => {};
  control.endings = [
    async () => {},
    async () => {
      throw new Error("Controlled close failure");
    },
    () =>
      new Promise<void>((resolve) => {
        release = () => {
          control.calls.push("second:closed");
          resolve();
        };
      }),
    async () => {},
    async () => {},
  ];
  const database = attachmentDatabase();
  await database.start();
  const stopped = database.stop().catch((error: unknown) => error);
  await Promise.resolve();
  expect(control.calls.some((call) => call.includes("DROP DATABASE"))).toBe(
    false,
  );
  release();
  const error = await stopped;
  const dropped = control.calls.findIndex((call) =>
    call.includes("DROP DATABASE"),
  );
  expect(dropped).toBeGreaterThan(control.calls.indexOf("second:closed"));
  expect(control.calls[dropped]).toMatch(
    /^0:DROP DATABASE IF EXISTS "osc_images_[a-f0-9]+"$/,
  );
  expect(control.calls.at(-1)).toBe("end:0");
  expect(error).toBeInstanceOf(AggregateError);
});
