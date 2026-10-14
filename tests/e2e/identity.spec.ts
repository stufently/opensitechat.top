import {
  test,
  expect,
  type BrowserContext,
  type Frame,
  type Page,
} from "@playwright/test";
test("identify rotates history; reset clears other tabs; email scanners do not consume continuation", async ({
  browser,
  request,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage(),
    other = await context.newPage();
  try {
    await page.goto("http://localhost:6433");
    const frame = page.frameLocator('iframe[title="OpenSiteChat support"]');
    await frame.getByRole("button", { name: "Chat with us" }).click();
    await frame
      .getByRole("textbox", { name: "Write a message…" })
      .fill("IDENTITY PRIVATE HISTORY");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      frame.getByText("IDENTITY PRIVATE HISTORY", { exact: true }),
    ).toBeVisible();
    await other.goto("http://localhost:6433");
    const otherFrame = other.frameLocator(
      'iframe[title="OpenSiteChat support"]',
    );
    await otherFrame.getByRole("button", { name: "Chat with us" }).click();
    await expect(
      otherFrame.getByText("IDENTITY PRIVATE HISTORY", { exact: true }),
    ).toBeVisible();
    const assertion = await (
      await request.get("http://localhost:6433/assertion")
    ).json();
    const result = await page.evaluate(
      (a) => (window as any).OpenSiteChat.identify(a),
      assertion,
    );
    expect(result.history_policy).toBe("attached");
    await page.reload();
    await frame.getByRole("button", { name: "Chat with us" }).click();
    await expect(
      frame.getByText("IDENTITY PRIVATE HISTORY", { exact: true }),
    ).toBeVisible();
    await expect(
      otherFrame.getByText("IDENTITY PRIVATE HISTORY", { exact: true }),
    ).toBeVisible();
    await frame.getByRole("button", { name: "Continue by email" }).click();
    await frame
      .getByRole("textbox", { name: "Name (optional)" })
      .fill("Browser Visitor");
    await frame
      .getByRole("textbox", { name: "Email", exact: true })
      .fill("browser@example.test");
    await frame.getByRole("button", { name: "Email me a link" }).click();
    await expect(
      frame.getByText("Check your inbox for a one-time link.", { exact: true }),
    ).toBeVisible();
    const links = await (
        await request.get("http://localhost:6433/mailbox")
      ).json(),
      link = links.at(-1).url;
    await request.get(link.split("#")[0]);
    const continuation = await context.newPage();
    await continuation.addInitScript(() => {
      Object.defineProperty(window, "localStorage", {
        get() {
          throw new DOMException("Blocked", "SecurityError");
        },
      });
      Object.defineProperty(window, "sessionStorage", {
        get() {
          throw new DOMException("Blocked", "SecurityError");
        },
      });
    });
    await continuation.goto(link);
    await expect(continuation).toHaveURL(/\/widget\/email$/);
    await continuation.getByRole("button", { name: "Continue chat" }).click();
    await expect(
      continuation
        .frameLocator('iframe[title="Conversation"]')
        .getByText("IDENTITY PRIVATE HISTORY", { exact: true }),
    ).toBeVisible();
    await page.evaluate(() => (window as any).OpenSiteChat.reset());
    await expect(
      frame.getByText("IDENTITY PRIVATE HISTORY", { exact: true }),
    ).toHaveCount(0);
    await expect(
      otherFrame.getByText("IDENTITY PRIVATE HISTORY", { exact: true }),
    ).toHaveCount(0);
  } finally {
    await context.close();
  }
});

const fixtureUrl = "http://localhost:6433/privacy-test/fixture";
const draftBody = "cross-tab adopt draft";

async function installHolders(context: BrowserContext) {
  await context.addInitScript(() => {
    const host = window as Window & {
      __oscBcCounts?: () => { held: number };
      __oscReleaseInvalidate?: () => void;
      __oscWsCounts?: () => {
        held: number;
        closed: boolean;
        opened: number;
        released: number;
      };
      __oscReleaseClose?: () => void;
    };
    let top = false;
    try {
      top = window.top === window;
    } catch {
      top = false;
    }
    if (top) {
      const Native = window.BroadcastChannel;
      const desc = Object.getOwnPropertyDescriptor(
        Native.prototype,
        "onmessage",
      );
      if (!desc?.set) return;
      const nativeSet = desc.set;
      const held: MessageEvent[] = [];
      let userHandler: ((event: MessageEvent) => void) | null = null;
      let channel: BroadcastChannel | null = null;
      let released = false;
      const Holding = function Holding(this: BroadcastChannel, name: string) {
        const created = new Native(name);
        if (typeof name !== "string" || !/^osc:https?:\/\//.test(name))
          return created;
        channel = created;
        nativeSet.call(
          created,
          function (this: BroadcastChannel, event: MessageEvent) {
            const data = event?.data as { type?: unknown } | null;
            if (!released && data?.type === "invalidate") {
              held.push(event);
              return;
            }
            if (typeof userHandler === "function")
              userHandler.call(this, event);
          },
        );
        Object.defineProperty(created, "onmessage", {
          configurable: true,
          enumerable: true,
          get() {
            return userHandler;
          },
          set(fn: ((event: MessageEvent) => void) | null) {
            userHandler = typeof fn === "function" ? fn : null;
          },
        });
        return created;
      } as unknown as typeof BroadcastChannel;
      Holding.prototype = Native.prototype;
      window.BroadcastChannel = Holding;
      host.__oscBcCounts = () => ({ held: held.length });
      host.__oscReleaseInvalidate = () => {
        if (released) return;
        released = true;
        const pending = held.splice(0);
        const target = channel;
        if (!target) return;
        for (const event of pending) {
          if (typeof userHandler === "function")
            userHandler.call(target, event);
        }
      };
      return;
    }
    const NativeWS = window.WebSocket;
    const desc = Object.getOwnPropertyDescriptor(NativeWS.prototype, "onclose");
    if (!desc?.set) return;
    const nativeSet = desc.set;
    const held: {
      event: CloseEvent;
      fn: ((event: CloseEvent) => void) | null;
      socket: WebSocket;
    }[] = [];
    let opened = 0;
    let released = 0;
    const HoldingWS = function HoldingWS(
      this: WebSocket,
      url: string | URL,
      protocols?: string | string[],
    ) {
      const socket =
        protocols === undefined
          ? new NativeWS(url)
          : new NativeWS(url, protocols);
      let userHandler: ((event: CloseEvent) => void) | null = null;
      socket.addEventListener("open", () => {
        opened += 1;
      });
      nativeSet.call(socket, function (this: WebSocket, event: CloseEvent) {
        if (event?.code === 1008) {
          held.push({ event, fn: userHandler, socket: this });
          return;
        }
        if (typeof userHandler === "function") userHandler.call(this, event);
      });
      Object.defineProperty(socket, "onclose", {
        configurable: true,
        enumerable: true,
        get() {
          return userHandler;
        },
        set(fn: ((event: CloseEvent) => void) | null) {
          userHandler = typeof fn === "function" ? fn : null;
        },
      });
      return socket;
    } as unknown as typeof WebSocket;
    HoldingWS.prototype = NativeWS.prototype;
    Object.defineProperties(HoldingWS, {
      CONNECTING: { value: NativeWS.CONNECTING },
      OPEN: { value: NativeWS.OPEN },
      CLOSING: { value: NativeWS.CLOSING },
      CLOSED: { value: NativeWS.CLOSED },
    });
    window.WebSocket = HoldingWS;
    host.__oscWsCounts = () => ({
      held: held.length,
      closed:
        held.length > 0 &&
        held.every((item) => item.socket.readyState === NativeWS.CLOSED),
      opened,
      released,
    });
    host.__oscReleaseClose = () => {
      const pending = held.splice(0);
      released += pending.length;
      for (const item of pending) {
        if (typeof item.fn === "function")
          item.fn.call(item.socket, item.event);
      }
    };
  });
}

function widgetFrame(page: Page): Frame {
  const frame = page
    .frames()
    .find((item) => /\/widget\/index\.html/.test(item.url()));
  if (!frame) throw new Error("widget frame missing");
  return frame;
}

async function sessionHash(page: Page, siteKey: string) {
  return page.evaluate(async (key) => {
    const script = document.querySelector(
      `script[data-site="${key}"]`,
    ) as HTMLScriptElement | null;
    if (!script?.src) return "missing-script";
    const origin = new URL(script.src).origin;
    const raw = localStorage.getItem(`osc:${origin}:${key}:session`);
    if (!raw) return "missing-session";
    let token = "";
    try {
      const parsed = JSON.parse(raw) as { token?: unknown };
      if (typeof parsed.token === "string") token = parsed.token;
    } catch {
      return "bad-session";
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return "bad-token";
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(token),
    );
    return [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  }, siteKey);
}

async function withTimeout<T>(promise: Promise<T>, label: string, ms = 15_000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function gate() {
  let opened = false;
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = () => {
      if (opened) return;
      opened = true;
      resolve();
    };
  });
  return { promise, release };
}

async function storageFlags(page: Page, siteKey: string, body: string) {
  return page.evaluate(
    ({ key, expected }) => {
      const script = document.querySelector(
        `script[data-site="${key}"]`,
      ) as HTMLScriptElement | null;
      if (!script?.src) {
        return {
          draftMatches: false,
          pendingMatches: false,
          pendingAbsent: false,
        };
      }
      const origin = new URL(script.src).origin;
      const draftRaw = localStorage.getItem(`osc:${origin}:${key}:draft`);
      const pendingRaw = localStorage.getItem(`osc:${origin}:${key}:pending`);
      const matches = (raw: string | null) => {
        if (raw === null) return false;
        try {
          const parsed = JSON.parse(raw) as { body?: unknown };
          return parsed.body === expected;
        } catch {
          return false;
        }
      };
      return {
        draftMatches: matches(draftRaw),
        pendingMatches: matches(pendingRaw),
        pendingAbsent: pendingRaw === null,
      };
    },
    { key: siteKey, expected: body },
  );
}

test("adopt clears pending stored after the other tab reset", async ({
  browser,
  request,
}) => {
  test.setTimeout(60_000);
  const fixture = (await (await request.post(fixtureUrl)).json()) as {
    site_key?: string;
  };
  const siteKey = fixture.site_key ?? "";
  expect(siteKey).toMatch(/^[a-f0-9]{48}$/);
  const context = await browser.newContext();
  let cleanupPageA: Page | undefined;
  let messagePosts = 0;
  const onRequest = (req: { method: () => string; url: () => string }) => {
    if (req.method() !== "POST") return;
    const pathname = new URL(req.url()).pathname;
    if (
      pathname === "/api/v1/widget/conversations" ||
      pathname.endsWith("/messages")
    )
      messagePosts += 1;
  };
  const seen401 = gate();
  const release401 = gate();
  const tails: Promise<unknown>[] = [];
  const auth401 = { status: 0, hasBody: false, held: 0 };
  let routed = false;
  try {
    await installHolders(context);
    const pageA = await context.newPage();
    cleanupPageA = pageA;
    const pageB = await context.newPage();
    pageA.on("request", onRequest);
    pageB.on("request", onRequest);
    const siteUrl = `http://localhost:6433/?site=${siteKey}`;
    await pageA.goto(siteUrl);
    await expect
      .poll(() => sessionHash(pageA, siteKey), { timeout: 15_000 })
      .toMatch(/^[0-9a-f]{64}$/);
    await pageB.goto(siteUrl);
    const frameA = pageA.frameLocator('iframe[title="OpenSiteChat support"]');
    const frameB = pageB.frameLocator('iframe[title="OpenSiteChat support"]');
    await frameA
      .getByRole("button", { name: "Chat with us", exact: true })
      .click();
    await frameB
      .getByRole("button", { name: "Chat with us", exact: true })
      .click();
    const textA = frameA.getByRole("textbox", {
      name: "Write a message…",
      exact: true,
    });
    const textB = frameB.getByRole("textbox", {
      name: "Write a message…",
      exact: true,
    });
    await expect(textA).toBeVisible();
    await expect(textB).toBeVisible();
    const widgetA = widgetFrame(pageA);
    const widgetB = widgetFrame(pageB);
    await widgetA.waitForFunction(
      () =>
        ((
          window as { __oscWsCounts?: () => { opened: number } }
        ).__oscWsCounts?.().opened ?? 0) >= 1,
      null,
      { timeout: 15_000 },
    );
    await widgetB.waitForFunction(
      () =>
        ((
          window as { __oscWsCounts?: () => { opened: number } }
        ).__oscWsCounts?.().opened ?? 0) >= 1,
      null,
      { timeout: 15_000 },
    );
    const hashA = await sessionHash(pageA, siteKey);
    const hashB = await sessionHash(pageB, siteKey);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    expect(hashB).toBe(hashA);

    const resetHttp = pageB.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/v1/widget/reset",
      { timeout: 15_000 },
    );
    const capturedBroadcast = pageA.waitForFunction(
      () =>
        ((
          window as { __oscBcCounts?: () => { held: number } }
        ).__oscBcCounts?.().held ?? 0) >= 1,
      null,
      { timeout: 15_000 },
    );
    const capturedClose = widgetA.waitForFunction(
      () => {
        const counts = (
          window as {
            __oscWsCounts?: () => { held: number; closed: boolean };
          }
        ).__oscWsCounts?.();
        return Boolean(counts && counts.held >= 1 && counts.closed);
      },
      null,
      { timeout: 15_000 },
    );
    const resetOutcome = pageB.evaluate(async () => {
      const api = (
        window as {
          OpenSiteChat?: { reset?: () => Promise<{ token?: unknown }> };
        }
      ).OpenSiteChat;
      if (!api || typeof api.reset !== "function")
        return { ok: false, error: "NOT_READY" };
      try {
        const result = await api.reset();
        const ok =
          typeof result?.token === "string" &&
          /^[A-Za-z0-9_-]{43}$/.test(result.token);
        return { ok, error: ok ? "" : "MALFORMED" };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : "UNKNOWN",
        };
      }
    });
    const outcome = await resetOutcome;
    if (!outcome.ok && outcome.error === "SESSION_CHANGED") {
      throw new Error(
        "B reset SESSION_CHANGED self-renew beat the HTTP reset; refusing to treat it as success",
      );
    }
    expect(outcome.ok, outcome.error).toBe(true);
    const http = await resetHttp;
    expect(http.ok()).toBe(true);
    expect(http.status()).toBe(200);
    await capturedBroadcast;
    await capturedClose;
    const hashBAfterReset = await sessionHash(pageB, siteKey);
    expect(hashBAfterReset).toMatch(/^[0-9a-f]{64}$/);
    expect(hashBAfterReset).not.toBe(hashA);
    await expect
      .poll(() => storageFlags(pageA, siteKey, draftBody), { timeout: 15_000 })
      .toMatchObject({ pendingAbsent: true, draftMatches: false });

    await pageA.route("**/api/v1/widget/conversations", async (route) => {
      const task = (async () => {
        if (route.request().method() !== "POST" || auth401.held > 0) {
          await route.continue();
          return;
        }
        auth401.held += 1;
        const upstream = await route.fetch();
        const status = upstream.status();
        const body = await upstream.text();
        auth401.status = status;
        auth401.hasBody = body.length > 0;
        const contentType =
          upstream.headers()["content-type"] ?? "application/json";
        seen401.release();
        if (status === 401 && body.length > 0) await release401.promise;
        await route.fulfill({ status, contentType, body });
      })();
      tails.push(task.catch(() => undefined));
      await task;
    });
    routed = true;
    await textA.fill(draftBody);
    await frameA.getByRole("button", { name: "Send", exact: true }).click();
    await withTimeout(seen401.promise, "genuine 401 was not captured");
    expect(auth401.status).toBe(401);
    expect(auth401.hasBody).toBe(true);
    await expect
      .poll(() => storageFlags(pageA, siteKey, draftBody), { timeout: 15_000 })
      .toMatchObject({ pendingMatches: true, pendingAbsent: false });
    expect(messagePosts).toBe(1);

    const openedBefore = await widgetA.evaluate(
      () =>
        (
          window as { __oscWsCounts?: () => { opened: number } }
        ).__oscWsCounts?.().opened ?? 0,
    );
    await pageA.evaluate(() => {
      (
        window as { __oscReleaseInvalidate?: () => void }
      ).__oscReleaseInvalidate?.();
    });
    await widgetA.waitForFunction(
      (previous) =>
        ((
          window as { __oscWsCounts?: () => { opened: number } }
        ).__oscWsCounts?.().opened ?? 0) > previous,
      openedBefore,
      { timeout: 15_000 },
    );
    await expect(textA).toHaveValue("");
    await expect(frameA.getByText(draftBody, { exact: true })).toHaveCount(0);
    const adopted = await storageFlags(pageA, siteKey, draftBody);
    expect(adopted).toMatchObject({
      pendingAbsent: true,
      pendingMatches: false,
      draftMatches: false,
    });

    release401.release();
    await Promise.all(tails);
    expect(await sessionHash(pageB, siteKey)).toBe(hashBAfterReset);
    await expect(textB).toHaveValue("");
    await expect(frameB.getByText(draftBody, { exact: true })).toHaveCount(0);
    await expect(textA).toHaveValue("");
    expect(messagePosts).toBe(1);

    await widgetA.evaluate(() => {
      (window as { __oscReleaseClose?: () => void }).__oscReleaseClose?.();
    });
    await widgetA.waitForFunction(
      () =>
        ((
          window as { __oscWsCounts?: () => { released: number } }
        ).__oscWsCounts?.().released ?? 0) >= 1,
      null,
      { timeout: 15_000 },
    );
    await expect(textA).toHaveValue("");
    await expect(frameA.getByText(draftBody, { exact: true })).toHaveCount(0);
    expect(await sessionHash(pageB, siteKey)).toBe(hashBAfterReset);
    expect(messagePosts).toBe(1);

    await pageA.reload();
    await frameA
      .getByRole("button", { name: "Chat with us", exact: true })
      .click();
    const reloaded = frameA.getByRole("textbox", {
      name: "Write a message…",
      exact: true,
    });
    await expect(reloaded).toBeVisible();
    await expect(reloaded).toHaveValue("");
    await expect(frameA.getByText(draftBody, { exact: true })).toHaveCount(0);
    expect(messagePosts).toBe(1);
  } finally {
    release401.release();
    await Promise.all(tails.map((tail) => tail.catch(() => undefined)));
    if (routed && cleanupPageA) {
      await cleanupPageA
        .unroute("**/api/v1/widget/conversations")
        .catch(() => undefined);
    }
    for (const page of context.pages()) {
      await page
        .evaluate(() => {
          (
            window as { __oscReleaseInvalidate?: () => void }
          ).__oscReleaseInvalidate?.();
        })
        .catch(() => undefined);
      for (const frame of page.frames()) {
        await frame
          .evaluate(() => {
            (
              window as { __oscReleaseClose?: () => void }
            ).__oscReleaseClose?.();
          })
          .catch(() => undefined);
      }
    }
    await context.close().catch(() => undefined);
  }
});

test("a peer renewal cannot overwrite the identified session before its broadcast arrives", async ({
  browser,
  request,
}) => {
  test.setTimeout(60000);
  await request.get("http://localhost:6433/fixture");
  const context = await browser.newContext();
  await installHolders(context);
  const page = await context.newPage(),
    other = await context.newPage();
  const csatSeen = gate(),
    csatReply = gate(),
    identified = gate(),
    identifyReply = gate(),
    renewalSeen = gate(),
    renewalReply = gate(),
    mainReads = gate();
  let paused = false,
    armed = false,
    renewing = false;
  try {
    await page.route("**/api/v1/widget/**", async (route) => {
      if (paused && route.request().method() === "GET") await mainReads.promise;
      await route.continue();
    });
    await page.route("**/api/v1/widget/identify", async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      identified.release();
      await identifyReply.promise;
      await route.fulfill({ response });
    });
    await other.route(
      "**/api/v1/widget/conversations/*/csat",
      async (route) => {
        if (!armed) return route.continue();
        armed = false;
        csatSeen.release();
        await csatReply.promise;
        const response = await route.fetch();
        expect(response.status()).toBe(401);
        await route.fulfill({ response });
      },
    );
    await other.route("**/api/v1/widget/sessions", async (route) => {
      if (!renewing) return route.continue();
      renewing = false;
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      renewalSeen.release();
      await renewalReply.promise;
      await route.fulfill({ response });
    });
    await page.goto("http://localhost:6433");
    const first = page.frameLocator('iframe[title="OpenSiteChat support"]'),
      second = other.frameLocator('iframe[title="OpenSiteChat support"]');
    await first.getByRole("button", { name: "Chat with us" }).click();
    const body = "IDENTIFIED RENEWAL RACE HISTORY";
    await first.getByRole("textbox", { name: "Write a message…" }).fill(body);
    await first.getByRole("button", { name: "Send", exact: true }).click();
    await expect(first.getByText(body, { exact: true })).toBeVisible();
    await other.goto("http://localhost:6433");
    await second.getByRole("button", { name: "Chat with us" }).click();
    await expect(second.getByText(body, { exact: true })).toBeVisible();
    const key = await page
      .locator("script[data-site]")
      .getAttribute("data-site");
    expect(key).toMatch(/^[a-f0-9]{48}$/);
    armed = true;
    await withTimeout(csatSeen.promise, "PEER_POLL_MISSING");
    paused = true;
    const assertion = await (
      await request.get("http://localhost:6433/assertion")
    ).json();
    const result = page.evaluate(
      (value) => (window as any).OpenSiteChat.identify(value),
      assertion,
    );
    await withTimeout(identified.promise, "IDENTIFY_NOT_COMMITTED");
    renewing = true;
    csatReply.release();
    await withTimeout(renewalSeen.promise, "PEER_RENEWAL_MISSING");
    identifyReply.release();
    expect((await result).history_policy).toBe("attached");
    const committedHash = await sessionHash(page, key!);
    expect(committedHash).toMatch(/^[a-f0-9]{64}$/);
    mainReads.release();
    renewalReply.release();
    await expect(second.getByText(body, { exact: true })).toBeVisible();
    await expect.poll(() => sessionHash(page, key!)).toBe(committedHash);
    await other.evaluate(() => (window as any).__oscReleaseInvalidate());
    await page.reload();
    await first.getByRole("button", { name: "Chat with us" }).click();
    await expect(first.getByText(body, { exact: true })).toBeVisible();
  } finally {
    for (const item of [csatReply, identifyReply, renewalReply, mainReads])
      item.release();
    await context.close();
  }
});

test("an initiator401 cannot discard a successful identity rotation", async ({
  browser,
  request,
}) => {
  test.setTimeout(60000);
  await request.get("http://localhost:6433/fixture");
  const context = await browser.newContext();
  await context.addInitScript(() => {
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await nativeFetch(...args);
      if (
        response.status === 401 &&
        new URL(response.url).pathname.endsWith("/csat")
      ) {
        const json = response.json.bind(response);
        response.json = async () => {
          const body = await json();
          setTimeout(() => {
            (window as any).__initiator401Consumed = true;
          }, 0);
          return body;
        };
      }
      return response;
    };
  });
  const page = await context.newPage();
  const csatSeen = gate(),
    csatReply = gate(),
    identified = gate(),
    identifyReply = gate();
  let armed = false;
  try {
    await page.route("**/api/v1/widget/conversations/*/csat", async (route) => {
      if (!armed) return route.continue();
      armed = false;
      csatSeen.release();
      await csatReply.promise;
      const response = await route.fetch();
      expect(response.status()).toBe(401);
      await route.fulfill({ response });
    });
    await page.route("**/api/v1/widget/identify", async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      identified.release();
      await identifyReply.promise;
      await route.fulfill({ response });
    });
    await page.goto("http://localhost:6433");
    const frame = page.frameLocator('iframe[title="OpenSiteChat support"]');
    await frame.getByRole("button", { name: "Chat with us" }).click();
    const body = "INITIATOR ROTATION HISTORY";
    await frame.getByRole("textbox", { name: "Write a message…" }).fill(body);
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await expect(frame.getByText(body, { exact: true })).toBeVisible();
    armed = true;
    await withTimeout(csatSeen.promise, "INITIATOR_POLL_MISSING");
    const assertion = await (
      await request.get("http://localhost:6433/assertion")
    ).json();
    const result = page
      .evaluate(
        (value) => (window as any).OpenSiteChat.identify(value),
        assertion,
      )
      .then(
        (value) => ({ value, error: undefined }),
        () => ({ value: undefined, error: "ROTATION_DISCARDED" }),
      );
    await withTimeout(identified.promise, "IDENTIFY_NOT_COMMITTED");
    csatReply.release();
    await expect
      .poll(() =>
        widgetFrame(page).evaluate(
          () => (window as any).__initiator401Consumed === true,
        ),
      )
      .toBe(true);
    identifyReply.release();
    const outcome = await result;
    expect(outcome.error).toBeUndefined();
    expect(outcome.value.history_policy).toBe("attached");
    await expect(frame.getByText(body, { exact: true })).toBeVisible();
    await page.reload();
    await frame.getByRole("button", { name: "Chat with us" }).click();
    await expect(frame.getByText(body, { exact: true })).toBeVisible();
  } finally {
    csatReply.release();
    identifyReply.release();
    await context.close();
  }
});
