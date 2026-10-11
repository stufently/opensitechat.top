import { test, expect } from "@playwright/test";

test("a queued typing callback cannot use a conversation cleared by reset", async ({
  browser,
}) => {
  const context = await browser.newContext();
  try {
    await context.addInitScript(() => {
      const original = window.setTimeout.bind(window),
        callbacks: Array<() => void> = [];
      Object.defineProperty(window, "oscQueuedTyping", { value: callbacks });
      window.setTimeout = ((handler: any, timeout?: number, ...args: any[]) => {
        if (timeout === 400 && typeof handler === "function")
          callbacks.push(() => handler(...args));
        return original(handler, timeout, ...args);
      }) as typeof window.setTimeout;
    });
    const page = await context.newPage();
    await page.goto("http://localhost:6433");
    const frame = page.frameLocator('iframe[title="OpenSiteChat support"]');
    await frame.getByRole("button", { name: "Chat with us" }).click();
    await frame
      .getByRole("textbox", { name: "Write a message…" })
      .fill("Typing reset regression");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      frame.getByText("Typing reset regression", { exact: true }),
    ).toBeVisible();
    await frame
      .getByRole("textbox", { name: "Write a message…" })
      .fill("old typing draft");
    const child = page
      .frames()
      .find((value) => value.url().includes("/widget/"))!;
    await expect
      .poll(() =>
        child.evaluate(() => Reflect.get(window, "oscQueuedTyping").length),
      )
      .toBeGreaterThan(0);
    await page.evaluate(() => Reflect.get(window, "OpenSiteChat").reset());
    await expect(
      frame.getByRole("textbox", { name: "Write a message…" }),
    ).toHaveValue("");
    await expect(
      frame.getByText("Typing reset regression", { exact: true }),
    ).toHaveCount(0);
    await child.evaluate(() => Reflect.get(window, "oscQueuedTyping").at(-1)());
  } finally {
    await context.close().catch(() => {});
  }
});
import { randomUUID } from "node:crypto";

test("a retired session response cannot disable an already ready replacement socket", async ({
  browser,
  request,
}) => {
  const context = await browser.newContext(),
    page = await context.newPage();
  let release: (() => void) | undefined,
    reads = 0,
    socketCount = 0;
  let replacementReady!: () => void;
  let replacementCursor!: () => void;
  const ready = new Promise<void>((resolve) => {
    replacementReady = resolve;
  });
  const initialHint = new Promise<void>((resolve) => {
    replacementCursor = resolve;
  });
  page.on("websocket", (socket) => {
    const index = ++socketCount;
    socket.on("framereceived", (frame) => {
      const packet = JSON.parse(String(frame.payload));
      if (index > 1 && packet.type === "ready") replacementReady();
      if (index > 1 && packet.type === "cursor") replacementCursor();
    });
  });
  page.on("request", (request) => {
    if (/\/api\/v1\/widget\/conversations\/[^/]+\/events\?/.test(request.url()))
      reads++;
  });
  try {
    await page.goto("http://localhost:6433");
    const frame = page.frameLocator('iframe[title="OpenSiteChat support"]');
    await frame.getByRole("button", { name: "Chat with us" }).click();
    await frame
      .getByRole("textbox", { name: "Write a message…" })
      .fill("OLD SESSION HISTORY");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      frame.getByText("OLD SESSION HISTORY", { exact: true }),
    ).toBeVisible();
    await page.waitForTimeout(200);
    let snapshotReady!: () => void;
    const snapshot = new Promise<void>((resolve) => {
      snapshotReady = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let armed = true;
    await context.route(
      "**/api/v1/widget/conversations/*/events?*",
      async (route) => {
        if (!armed) {
          await route.continue();
          return;
        }
        armed = false;
        const response = await route.fetch();
        snapshotReady();
        await hold;
        await route.fulfill({ response });
      },
    );
    await frame
      .getByRole("textbox", { name: "Write a message…" })
      .fill("HISTORY BEFORE IDENTIFY");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await snapshot;
    const assertion = await (
      await request.get("http://localhost:6433/assertion")
    ).json();
    await page.evaluate(
      (value) => (window as any).OpenSiteChat.identify(value),
      assertion,
    );
    await ready;
    release!();
    await page.waitForTimeout(500);
    await expect(
      frame.getByText("Leave a message — we’ll reply when available", {
        exact: true,
      }),
    ).toBeVisible();
    // A fresh subscription can receive its first heads hint at the server's 5s tick.
    await initialHint;
    await page.waitForTimeout(500);
    const settledReads = reads;
    await page.waitForTimeout(6000);
    expect(reads).toBe(settledReads);
  } finally {
    release?.();
    await context.close();
  }
});

test("a cursor arriving during an older HTTP snapshot is drained without another message", async ({
  browser,
  request,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  let release: (() => void) | undefined;
  let cursorReady!: () => void;
  const cursor = new Promise<void>((resolve) => {
    cursorReady = resolve;
  });
  page.on("websocket", (socket) =>
    socket.on("framereceived", (frame) => {
      const packet = JSON.parse(String(frame.payload));
      if (packet.type === "cursor" && packet.public_seq === "3") cursorReady();
    }),
  );
  try {
    await page.goto("http://localhost:6433");
    const frame = page.frameLocator('iframe[title="OpenSiteChat support"]');
    await frame.getByRole("button", { name: "Chat with us" }).click();
    await frame
      .getByRole("textbox", { name: "Write a message…" })
      .fill("CURSOR BASELINE");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      frame.getByText("CURSOR BASELINE", { exact: true }),
    ).toBeVisible();
    await page.waitForTimeout(200);
    let snapshotReady!: (value: {
      headers: Record<string, string>;
      url: string;
    }) => void;
    const snapshot = new Promise<{
      headers: Record<string, string>;
      url: string;
    }>((resolve) => {
      snapshotReady = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let armed = true;
    await context.route(
      "**/api/v1/widget/conversations/*/events?*",
      async (route) => {
        if (!armed) {
          await route.continue();
          return;
        }
        armed = false;
        const response = await route.fetch();
        snapshotReady({
          headers: await route.request().allHeaders(),
          url: route.request().url(),
        });
        await hold;
        await route.fulfill({ response });
      },
    );
    await frame
      .getByRole("textbox", { name: "Write a message…" })
      .fill("CURSOR SECOND");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    const stale = await snapshot;
    const finalResponse = await request.post(
      stale.url.replace(/\/events\?.*/, "/messages"),
      {
        headers: {
          authorization: stale.headers.authorization!,
          origin: "http://localhost:6432",
        },
        data: {
          client_message_id: randomUUID(),
          body: "CURSOR LAST REPLY",
          attachment_ids: [],
        },
      },
    );
    expect(finalResponse.status()).toBe(201);
    await cursor;
    release!();
    await expect(
      frame.getByText("CURSOR LAST REPLY", { exact: true }),
    ).toBeVisible({ timeout: 2000 });
  } finally {
    release?.();
    await context.close();
  }
});

test("healthy WebSocket avoids empty HTTP polls; disconnected open widget uses HTTP fallback", async ({
  browser,
}) => {
  const context = await browser.newContext();
  let blockSockets = false;
  const sockets: any[] = [];
  await context.routeWebSocket("**/api/v1/realtime", (route) => {
    if (blockSockets) route.close();
    else {
      sockets.push(route);
      route.connectToServer();
    }
  });
  const page = await context.newPage();
  let reads = 0;
  page.on("request", (request) => {
    if (/\/api\/v1\/widget\/conversations\/[^/]+\/events\?/.test(request.url()))
      reads++;
  });
  try {
    await page.goto("http://localhost:6433");
    const frame = page.frameLocator('iframe[title="OpenSiteChat support"]');
    await frame.getByRole("button", { name: "Chat with us" }).click();
    await frame
      .getByRole("textbox", { name: "Write a message…" })
      .fill("TRANSPORT FALLBACK CHECK");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      frame.getByText("TRANSPORT FALLBACK CHECK", { exact: true }),
    ).toBeVisible();
    await expect(
      frame.getByText("Leave a message — we’ll reply when available", {
        exact: true,
      }),
    ).toBeVisible();
    await page.waitForTimeout(500);
    const healthyReads = reads;
    await page.waitForTimeout(6000);
    expect(reads).toBe(healthyReads);
    blockSockets = true;
    for (const socket of sockets) socket.close();
    const disconnectedReads = reads;
    await expect
      .poll(() => reads, { timeout: 8000 })
      .toBeGreaterThan(disconnectedReads);
    await frame.getByRole("button", { name: "Close chat" }).click();
    await page.waitForTimeout(500);
    const closedReads = reads;
    await page.waitForTimeout(6000);
    expect(reads).toBe(closedReads);
  } finally {
    await context.close();
  }
});
