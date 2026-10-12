import { expect, test } from "vitest";
import { validateEngagement } from "../packages/domain/src/sites/engagement.js";
import { InvitationSession } from "../apps/widget/src/frame/engagement.js";

const rule = {
  enabled: true,
  path_prefix: "/pricing",
  delay_seconds: 15,
  text: "Need help?",
};
test("engagement validates Unicode limits and rejects hidden URL data and unexpected fields", () => {
  expect(
    validateEngagement({
      starters: [{ label: "😀".repeat(60), text: "Visible question" }],
      invitation: rule,
    }).starters,
  ).toHaveLength(1);
  for (const path of [
    "https://example.test",
    "//example.test",
    "/pricing?secret=yes",
    "/pricing#private",
    "/a\\b",
    "/a\n",
  ]) {
    expect(() =>
      validateEngagement({
        starters: [],
        invitation: { ...rule, path_prefix: path },
      }),
    ).toThrow("INVALID_ENGAGEMENT");
  }
  for (const input of [
    {
      starters: Array.from({ length: 4 }, () => ({
        label: "Q",
        text: "Question",
      })),
      invitation: null,
    },
    { starters: [{ label: "😀".repeat(61), text: "Q" }], invitation: null },
    { starters: [{ label: "Q", text: "Q".repeat(8001) }], invitation: null },
    { starters: [], invitation: { ...rule, delay_seconds: 14 } },
    { starters: [], invitation: { ...rule, delay_seconds: 121 } },
    { starters: [], invitation: { ...rule, text: "Q".repeat(241) } },
    { starters: [], invitation: rule, fingerprint: true },
  ])
    expect(() => validateEngagement(input)).toThrow("INVALID_ENGAGEMENT");
});
test("invitation requires consent, waits full delay and shows once per session", () => {
  const session = new InvitationSession("test", undefined, undefined);
  expect(session.mayShow(rule, "/pricing", false, 15000, 20000)).toBe(false);
  expect(session.mayShow(rule, "/contact", true, 15000, 20000)).toBe(false);
  expect(session.mayShow(rule, "/pricing", true, 14999, 20000)).toBe(false);
  expect(session.mayShow(rule, "/pricing", true, 15000, 20000)).toBe(true);
  session.markShown();
  expect(session.mayShow(rule, "/pricing", true, 15000, 20000)).toBe(false);
});
test("dismissal persists for 24 hours across sessions, storage denial keeps memory behavior", () => {
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
  const session = new InvitationSession("site", store, undefined);
  session.dismiss(1000);
  const next = new InvitationSession("site", store, undefined);
  expect(next.mayShow(rule, "/pricing", true, 15000, 86400999)).toBe(false);
  expect(next.mayShow(rule, "/pricing", true, 15000, 86401000)).toBe(true);
  const denied = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("denied");
    },
  };
  const memory = new InvitationSession("blocked", denied, denied);
  expect(memory.mayShow(rule, "/pricing", true, 15000, 1000)).toBe(true);
  memory.dismiss(1000);
  expect(memory.mayShow(rule, "/pricing", true, 15000, 1001)).toBe(false);
});
test("once-per-session marker survives iframe reload and remains scoped to its site", () => {
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
  const first = new InvitationSession("site-a", undefined, store);
  first.markShown();
  expect(
    new InvitationSession("site-a", undefined, store).mayShow(
      rule,
      "/pricing",
      true,
      15000,
      1000,
    ),
  ).toBe(false);
  expect(
    new InvitationSession("site-b", undefined, store).mayShow(
      rule,
      "/pricing",
      true,
      15000,
      1000,
    ),
  ).toBe(true);
});
