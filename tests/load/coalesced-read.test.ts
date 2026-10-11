import { expect, test } from "vitest";
import { coalescedRead } from "./coalesced-read.js";

test("a cursor arriving during an old snapshot is read after the current cursor advances", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const cursors: number[] = [];
  let cursor = 0;
  const read = coalescedRead(async () => {
    cursors.push(cursor);
    if (cursors.length === 1) await held;
    cursor++;
  });
  const first = read();
  await read();
  await read();
  expect(cursors).toEqual([0]);
  release();
  await first;
  expect(cursors).toEqual([0, 1]);
  await read();
  expect(cursors).toEqual([0, 1, 2]);
});

test("a queued repeat does not run after the workload is stopped", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let alive = true,
    calls = 0;
  const read = coalescedRead(
    async () => {
      calls++;
      await held;
    },
    () => alive,
  );
  const first = read();
  await read();
  alive = false;
  release();
  await first;
  expect(calls).toBe(1);
});
