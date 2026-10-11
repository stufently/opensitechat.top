import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { expect, test } from "vitest";

async function fixture(language = "en") {
  const handlers = new Map<string, (event: any) => void>();
  const shown: any[] = [],
    opened: string[] = [];
  const self = {
    location: { origin: "https://chat.example.test" },
    navigator: { language },
    addEventListener: (name: string, handler: (event: any) => void) =>
      handlers.set(name, handler),
    registration: {
      async showNotification(title: string, options: unknown) {
        shown.push({ title, options });
      },
    },
    clients: {
      async matchAll() {
        return [];
      },
      async openWindow(url: string) {
        opened.push(url);
      },
    },
  };
  vm.runInNewContext(
    await readFile("apps/dashboard/public/notifications-sw.js", "utf8"),
    { self, URL },
  );
  async function dispatch(name: string, event: any) {
    let pending: Promise<void> | undefined;
    handlers.get(name)!({
      ...event,
      waitUntil: (task: Promise<void>) => {
        pending = task;
      },
    });
    await pending;
  }
  return { shown, opened, dispatch };
}
const workspace = "11111111-1111-4111-8111-111111111111",
  conversation = "22222222-2222-4222-8222-222222222222";
test("push shows generic localized metadata and opens the scoped inbox URL without displaying chat text", async () => {
  const f = await fixture("ru-RU"),
    url = `https://chat.example.test/inbox?workspace_id=${workspace}&conversation_id=${conversation}`;
  await f.dispatch("push", {
    data: {
      json: () => ({
        event_id: "event-id",
        conversation_id: conversation,
        dashboard_url: url,
        body: "PRIVATE CHAT TEXT",
      }),
    },
  });
  expect(f.shown).toHaveLength(1);
  expect(f.shown[0]).toMatchObject({
    options: {
      body: "Новое событие поддержки",
      tag: "event-id",
      data: { url },
    },
  });
  expect(JSON.stringify(f.shown)).not.toContain("PRIVATE CHAT TEXT");
  await f.dispatch("notificationclick", {
    notification: { data: { url }, close() {} },
  });
  expect(f.opened).toEqual([url]);
});
test("push rejects cross-origin URLs, unscoped paths, and a mismatched conversation", async () => {
  const f = await fixture();
  for (const dashboard_url of [
    `https://evil.example/inbox?workspace_id=${workspace}&conversation_id=${conversation}`,
    `https://chat.example.test/settings?workspace_id=${workspace}&conversation_id=${conversation}`,
    `https://chat.example.test/inbox?workspace_id=${workspace}&conversation_id=${workspace}`,
  ]) {
    await f.dispatch("push", {
      data: { json: () => ({ conversation_id: conversation, dashboard_url }) },
    });
  }
  expect(f.shown).toEqual([]);
});
