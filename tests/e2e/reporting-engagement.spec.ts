import { test, expect, type WebSocketRoute } from "@playwright/test";
import { randomUUID } from "node:crypto";
for (const locale of ["en", "ru"] as const)
  test(`reports, closure ratings and consent-aware starters (${locale})`, async ({
    browser,
    request,
  }, info) => {
    test.setTimeout(90000);
    const f = await (await request.get("http://localhost:6433/fixture")).json(),
      staffContext = await browser.newContext(),
      visitorContext = await browser.newContext();
    try {
      const staff = await staffContext.newPage(),
        visitor = await visitorContext.newPage();
      await staff.goto("/");
      await staff
        .getByRole("textbox", { name: "Email", exact: true })
        .fill(f.email);
      await staff.getByLabel("Password", { exact: true }).fill(f.password);
      await staff.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(
        staff.getByRole("heading", { name: /^Inbox/ }),
      ).toBeVisible();
      const siteName = `Service ${locale} ${info.project.name}`;
      const response = await staffContext.request.post(
        `/api/v1/workspaces/${f.workspace}/sites`,
        {
          headers: { origin: "http://localhost:6432" },
          data: {
            name: siteName,
            origin: "http://localhost:6433",
            default_locale: locale,
          },
        },
      );
      expect(response.ok()).toBe(true);
      const site = await response.json();
      const ru = locale === "ru";
      if (ru)
        await staff
          .getByRole("combobox", { name: "Language", exact: true })
          .selectOption("ru");
      await staff.goto("/sites");
      const card = staff.locator("article.site-card").filter({
        has: staff.getByRole("heading", { name: siteName, exact: true }),
      });
      await card.locator("summary").click();
      const editor = card.locator(".engagement-editor");
      await editor
        .getByRole("button", {
          name: ru ? "Добавить кнопку" : "Add starter",
          exact: true,
        })
        .click();
      const question = `Visible service question ${locale} ${info.project.name}`;
      await editor
        .getByLabel(ru ? "Название кнопки" : "Button label", { exact: true })
        .fill(ru ? "Вопрос о помощи" : "Ask about help");
      await editor
        .getByLabel(ru ? "Текст сообщения" : "Message text", { exact: true })
        .fill(question);
      await editor
        .getByLabel(ru ? "Включить приглашение" : "Enable invitation", {
          exact: true,
        })
        .check();
      await editor
        .getByLabel(ru ? "Префикс пути" : "Path prefix", { exact: true })
        .fill("/site/");
      await editor
        .getByLabel(ru ? "Задержка, сек." : "Delay in seconds", { exact: true })
        .fill("15");
      await editor
        .getByLabel(ru ? "Текст приглашения" : "Invitation text", {
          exact: true,
        })
        .fill("Service invitation");
      await editor
        .getByRole("button", { name: ru ? "Сохранить" : "Save", exact: true })
        .click();
      await expect(editor.getByRole("status")).toHaveText(
        ru ? "Сохранено" : "Saved",
      );
      await visitor.goto(
        `http://localhost:6433/site/${site.public_key}?private_query=CANARY#private_hash`,
      );
      const frame = visitor.frameLocator(
        'iframe[title="OpenSiteChat support"]',
      );
      await frame
        .getByRole("button", {
          name: ru ? "Написать нам" : "Chat with us",
          exact: true,
        })
        .click();
      await expect(frame.locator(".starter p")).toHaveText(question);
      await expect(frame.locator(".message")).toHaveCount(0);
      // Only invitation timers use a controlled browser clock; domain clocks stay real.
      await visitor.clock.install();
      await visitor.clock.fastForward(16000);
      await expect(frame.locator(".invitation")).toHaveCount(0);
      await frame.locator("body").evaluate(() => {
        (window as any).__engagementPaths = [];
        addEventListener("message", (event) => {
          if (event.data?.type === "osc:engagement-path")
            (window as any).__engagementPaths.push(event.data.pathname);
        });
      });
      await frame
        .getByRole("checkbox", {
          name: ru
            ? "Разрешить приглашение в чат по пути этой страницы"
            : "Allow a chat invitation based on this page path",
          exact: true,
        })
        .check();
      await expect
        .poll(() =>
          frame
            .locator("body")
            .evaluate(() => (window as any).__engagementPaths),
        )
        .toEqual([`/site/${site.public_key}`]);
      // Run queued animation/effect callbacks before their invitation timer;
      // fastForward would coalesce the frame and schedule the timer after the jump.
      await visitor.clock.runFor(16000);
      await expect
        .poll(() =>
          frame
            .locator("body")
            .evaluate(
              () =>
                Object.keys(sessionStorage).filter(
                  (key) =>
                    key.startsWith("osc:engagement:") && key.endsWith(":shown"),
                ).length,
            ),
        )
        .toBe(0);
      await frame
        .getByRole("button", {
          name: ru ? "Закрыть чат" : "Close chat",
          exact: true,
        })
        .click();
      await visitor.clock.runFor(16000);
      await expect(
        frame.getByText("Service invitation", { exact: true }),
      ).toBeVisible();
      await expect(frame.locator(".message")).toHaveCount(0);
      // Every opening path consumes a visible invitation, including the ordinary launcher.
      await frame.locator("button.launcher").click();
      await frame
        .getByRole("button", {
          name: ru ? "Закрыть чат" : "Close chat",
          exact: true,
        })
        .click();
      await expect(frame.locator(".invitation")).toHaveCount(0);
      await frame
        .getByRole("button", {
          name: ru ? "Написать нам" : "Chat with us",
          exact: true,
        })
        .click();
      const createdResponse = visitor.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/v1/widget/conversations",
      );
      await frame
        .getByRole("button", {
          name: ru ? "Вопрос о помощи" : "Ask about help",
          exact: true,
        })
        .click();
      expect((await createdResponse).status()).toBe(201);
      await expect(frame.locator(".message.visitor p")).toHaveText(question);
      await expect(frame.locator(".starter")).toHaveCount(0);
      const list = await (
        await staffContext.request.get(
          `/api/v1/workspaces/${f.workspace}/conversations?site_id=${site.id}`,
        )
      ).json();
      const item = list.items.find((c: any) => c.site_id === site.id);
      expect(item).toBeTruthy();
      const h = { origin: "http://localhost:6432" },
        base = `/api/v1/workspaces/${f.workspace}/conversations/${item.id}`;
      const closed = await staffContext.request.post(`${base}/status`, {
        headers: h,
        data: { status: "resolved", expected_version: item.version },
      });
      expect(closed.ok()).toBe(true);
      await visitor.clock.fastForward(6000);
      await expect(
        frame.getByRole("button", {
          name: ru ? "Хорошо" : "Good",
          exact: true,
        }),
      ).toBeVisible();
      await frame
        .getByRole("button", { name: ru ? "Хорошо" : "Good", exact: true })
        .click();
      await expect(frame.locator(".csat [role=status]")).toHaveText(
        ru ? "Хорошо" : "Good",
      );
      await visitor.reload();
      await frame
        .getByRole("button", {
          name: ru ? "Написать нам" : "Chat with us",
          exact: true,
        })
        .click();
      await expect(frame.locator(".message.visitor p")).toHaveText(question);
      await expect(frame.locator(".csat [role=status]")).toHaveText(
        ru ? "Хорошо" : "Good",
      );
      const current = await closed.json();
      const reopened = await staffContext.request.post(`${base}/status`, {
        headers: h,
        data: { status: "open", expected_version: current.version },
      });
      expect(reopened.ok()).toBe(true);
      const next = await reopened.json();
      expect(
        (
          await staffContext.request.post(`${base}/status`, {
            headers: h,
            data: { status: "resolved", expected_version: next.version },
          })
        ).ok(),
      ).toBe(true);
      await visitor.clock.fastForward(6000);
      await expect(
        frame.getByRole("button", { name: ru ? "Плохо" : "Bad", exact: true }),
      ).toBeVisible();
      await frame
        .getByRole("button", { name: ru ? "Плохо" : "Bad", exact: true })
        .click();
      await expect(frame.locator(".csat [role=status]")).toHaveText(
        ru ? "Плохо" : "Bad",
      );
      await staff.goto("/reports");
      await staff
        .getByLabel(ru ? "Сайт" : "Site", { exact: true })
        .selectOption(site.id);
      await staff
        .getByLabel(ru ? "До, не включая (UTC)" : "Until, exclusive (UTC)", {
          exact: true,
        })
        .fill(new Date(Date.now() + 86400000).toISOString().slice(0, 10));
      await staff
        .getByRole("button", { name: ru ? "Показать" : "Apply", exact: true })
        .click();
      const metric = (label: string) =>
        staff
          .locator(".report-metrics > div")
          .filter({
            has: staff
              .locator("dt")
              .filter({ hasText: new RegExp(`^${label}$`) }),
          })
          .locator("dd");
      await expect(
        metric(ru ? "Новые обращения" : "New conversations"),
      ).toHaveText("1");
      await expect(
        metric(ru ? "Число оценок" : "Rating sample size"),
      ).toHaveText("2");
      await expect(
        metric(ru ? "Доля хороших оценок" : "Good rating rate"),
      ).toHaveText("50.0%");
      await expect(
        metric(ru ? "Число ответов" : "Reply sample size"),
      ).toHaveText("0");
      await expect(
        metric(
          ru ? "Медиана рабочего времени, сек." : "Median business seconds",
        ),
      ).toHaveText(ru ? "Нет данных" : "No data");
      const download = staff.waitForEvent("download");
      await staff
        .getByRole("button", {
          name: ru ? "Скачать CSV" : "Download CSV",
          exact: true,
        })
        .click();
      expect((await download).suggestedFilename()).toBe(
        "opensitechat-report.csv",
      );
      // A restored closed conversation may now require a new conversation.
      // Model the authoritative 409 without changing browser/domain clocks.
      await visitor.route(
        `**/conversations/${item.id}/messages`,
        async (route) => {
          if (route.request().method() === "POST")
            await route.fulfill({
              status: 409,
              contentType: "application/json",
              body: JSON.stringify({
                error: { code: "NEW_CONVERSATION_REQUIRED" },
              }),
            });
          else await route.continue();
        },
      );
      const followup = `Preserved next question ${locale} ${info.project.name}`;
      const createKeys: string[] = [];
      const createCommands: any[] = [];
      await visitor.route("**/widget/conversations", async (route) => {
        if (route.request().method() === "POST") {
          createKeys.push(route.request().headers()["idempotency-key"]!);
          createCommands.push(route.request().postDataJSON());
          if (createKeys.length === 1) {
            await route.fulfill({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({ error: { code: "UNAVAILABLE" } }),
            });
            return;
          }
        }
        await route.continue();
      });
      await frame
        .getByRole("textbox", {
          name: ru ? "Напишите сообщение…" : "Write a message…",
          exact: true,
        })
        .fill(followup);
      const retriedCreate = visitor.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/v1/widget/conversations" &&
          response.status() === 201,
      );
      const followupCreated = visitor.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/v1/widget/conversations",
      );
      await frame
        .getByRole("button", { name: ru ? /^Отправить/ : /^Send/ })
        .click();
      expect((await followupCreated).status()).toBe(503);
      // A pending-command effect may retry before a manual button is rendered.
      // Both paths must retain the exact persisted command and creation key.
      await expect
        .poll(async () => {
          const retry = frame.getByRole("button", {
            name: ru ? /^Повторить/ : /^Try again/,
          });
          if (
            createKeys.length === 1 &&
            (await retry.isVisible()) &&
            (await retry.isEnabled())
          )
            await retry.click();
          return createKeys.length;
        })
        .toBe(2);
      expect((await retriedCreate).status()).toBe(201);
      expect(createKeys).toHaveLength(2);
      expect(createKeys[1]).toBe(createKeys[0]);
      expect(createCommands[1]).toEqual(createCommands[0]);
      expect(createCommands[1].first_message.body).toBe(followup);
      expect(createCommands[1].first_message.client_message_id).toMatch(
        /^[0-9a-f-]{36}$/,
      );
      const nextConversation = (
        await (
          await staffContext.request.get(
            `/api/v1/workspaces/${f.workspace}/conversations?site_id=${site.id}`,
          )
        ).json()
      ).items;
      expect(nextConversation).toHaveLength(2);
      const newConversation = nextConversation.find(
        (c: any) => c.id !== item.id,
      );
      expect(newConversation).toBeTruthy();
      const nextMessages = await (
        await staffContext.request.get(
          `/api/v1/workspaces/${f.workspace}/conversations/${newConversation.id}/messages`,
        )
      ).json();
      expect(nextMessages.items).toHaveLength(1);
      expect(nextMessages.items[0].body).toBe(followup);
      expect(nextMessages.items[0].client_message_id).toBe(
        createCommands[0].first_message.client_message_id,
      );
      await expect(frame.locator(".message.visitor p")).toHaveText(followup);
      await expect(frame.locator(".csat")).toHaveCount(0);
    } finally {
      await staffContext.close();
      await visitorContext.close();
    }
  });

test("feedback request from a reset identity cannot disable the next visitor", async ({
  browser,
  request,
}, info) => {
  test.setTimeout(90000);
  const f = await (await request.get("http://localhost:6433/fixture")).json();
  const staffContext = await browser.newContext(),
    visitorContext = await browser.newContext();
  let release = () => {};
  try {
    const staff = await staffContext.newPage(),
      visitor = await visitorContext.newPage();
    await staff.goto("/");
    await staff
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(f.email);
    await staff.getByLabel("Password", { exact: true }).fill(f.password);
    await staff.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(staff.getByRole("heading", { name: /^Inbox/ })).toBeVisible();
    const h = { origin: "http://localhost:6432" },
      base = `/api/v1/workspaces/${f.workspace}`;
    const response = await staffContext.request.post(`${base}/sites`, {
      headers: h,
      data: {
        name: `Feedback reset ${info.project.name}`,
        origin: "http://localhost:6433",
        default_locale: "en",
      },
    });
    expect(response.ok()).toBe(true);
    const site = await response.json();
    await visitor.goto(`http://localhost:6433/site/${site.public_key}`);
    const frame = visitor.frameLocator('iframe[title="OpenSiteChat support"]');
    await frame
      .getByRole("button", { name: "Chat with us", exact: true })
      .click();
    async function createAndClose(body: string) {
      await frame
        .getByRole("textbox", { name: "Write a message…", exact: true })
        .fill(body);
      const createdResponse = visitor.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/v1/widget/conversations",
      );
      await frame.getByRole("button", { name: /^Send/ }).click();
      expect((await createdResponse).status()).toBe(201);
      await expect(frame.locator(".message.visitor p")).toHaveText(body);
      const list = await (
        await staffContext.request.get(
          `${base}/conversations?site_id=${site.id}`,
        )
      ).json();
      const item = list.items.find(
        (c: any) => c.status === "open" || c.status === "pending",
      );
      expect(item).toBeTruthy();
      const close = await staffContext.request.post(
        `${base}/conversations/${item.id}/status`,
        {
          headers: h,
          data: { status: "resolved", expected_version: item.version },
        },
      );
      expect(close.ok()).toBe(true);
      await expect(
        frame.getByRole("button", { name: "Good", exact: true }),
      ).toBeVisible();
      return item.id;
    }
    const first = await createAndClose(
      `First reset question ${info.project.name}`,
    );
    let held = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await visitor.route("**/conversations/*/csat", async (route) => {
      if (
        route.request().method() === "POST" &&
        route.request().url().includes(first)
      ) {
        held = true;
        await gate;
      }
      await route.continue();
    });
    await frame.getByRole("button", { name: "Good", exact: true }).click();
    await expect.poll(() => held).toBe(true);
    await visitor.evaluate(async () => {
      await (window as any).OpenSiteChat.reset();
    });
    await expect(frame.locator(".message")).toHaveCount(0);
    await expect(
      frame.getByRole("textbox", { name: "Write a message…", exact: true }),
    ).toBeEnabled();
    const second = await createAndClose(
      `Next reset question ${info.project.name}`,
    );
    expect(second).not.toBe(first);
    await expect(
      frame.getByRole("button", { name: "Good", exact: true }),
    ).toBeEnabled();
    const oldResponse = visitor.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes(`/conversations/${first}/csat`),
    );
    release();
    expect((await oldResponse).status()).toBe(401);
    await expect(
      frame.getByRole("button", { name: "Good", exact: true }),
    ).toBeEnabled();
    await frame.getByRole("button", { name: "Good", exact: true }).click();
    await expect(frame.locator(".csat [role=status]")).toHaveText("Good");
  } finally {
    release();
    await visitorContext.close();
    await staffContext.close();
  }
});

test("new conversation owns delayed history and realtime peer state", async ({
  browser,
  request,
}, info) => {
  test.setTimeout(120000);
  const f = await (await request.get("http://localhost:6433/fixture")).json();
  const staffContext = await browser.newContext(),
    visitorContext = await browser.newContext();
  let releaseEvents = () => {},
    releaseHistory = () => {};
  try {
    const staff = await staffContext.newPage(),
      visitor = await visitorContext.newPage();
    await staff.goto("/");
    await staff
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(f.email);
    await staff.getByLabel("Password", { exact: true }).fill(f.password);
    await staff.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(staff.getByRole("heading", { name: /^Inbox/ })).toBeVisible();
    const h = { origin: "http://localhost:6432" },
      base = `/api/v1/workspaces/${f.workspace}`;
    const siteResponse = await staffContext.request.post(`${base}/sites`, {
      headers: h,
      data: {
        name: `Conversation ownership ${info.project.name}`,
        origin: "http://localhost:6433",
        default_locale: "en",
      },
    });
    expect(siteResponse.status()).toBe(201);
    const site = await siteResponse.json();
    let socket: WebSocketRoute | undefined;
    let scriptedPeers = false;
    await visitorContext.routeWebSocket("**/api/v1/realtime", (route) => {
      socket = route;
      const server = route.connectToServer();
      server.onMessage((message) => {
        const packet = JSON.parse(String(message));
        // Keep the real server bridge; only make ephemeral peer timing deterministic.
        if (
          scriptedPeers &&
          ["receipt.updated", "typing.updated"].includes(packet.type)
        )
          return;
        route.send(message);
      });
    });
    await visitor.goto(`http://localhost:6433/site/${site.public_key}`);
    const frame = visitor.frameLocator('iframe[title="OpenSiteChat support"]');
    await frame
      .getByRole("button", { name: "Chat with us", exact: true })
      .click();
    async function send(body: string, path: string) {
      await frame
        .getByRole("textbox", { name: "Write a message…", exact: true })
        .fill(body);
      const response = visitor.waitForResponse(
        (r) =>
          r.request().method() === "POST" && new URL(r.url()).pathname === path,
      );
      await frame.getByRole("button", { name: /^Send/ }).click();
      const result = await response;
      expect(result.status()).toBe(201);
      return result.json();
    }
    const oldBody = "Old hidden first question";
    const first = await send(oldBody, "/api/v1/widget/conversations");
    const oldId = first.conversation.id;
    let oldVersion = first.conversation.version;
    // Real history exceeds the widget's 200-message window, so Previous messages
    // really returns stored messages absent from the currently visible window.
    for (let index = 0; index < 201; index++) {
      const reply = await staffContext.request.post(
        `${base}/conversations/${oldId}/messages`,
        {
          headers: h,
          data: {
            client_message_id: randomUUID(),
            body: `Old reply ${index}`,
            expected_version: oldVersion,
            attachment_ids: [],
            visibility: "public",
          },
        },
      );
      expect(reply.status()).toBe(201);
      oldVersion = (await reply.json()).conversation.version;
    }
    await visitor.reload();
    await frame
      .getByRole("button", { name: "Chat with us", exact: true })
      .click();
    await expect(frame.locator(".message.team")).toHaveCount(200);
    await expect(frame.getByText(oldBody, { exact: true })).toHaveCount(0);
    const visible = await send(
      "Old visible question",
      `/api/v1/widget/conversations/${oldId}/messages`,
    );
    await expect(
      frame.locator(".message.visitor:not(.optimistic) p"),
    ).toHaveText("Old visible question");
    await expect(
      frame.getByText("Leave a message — we’ll reply when available", {
        exact: true,
      }),
    ).toBeVisible();
    scriptedPeers = true;
    function receipt(id: string, read: string, delivered = read) {
      socket!.send(
        JSON.stringify({
          type: "receipt.updated",
          conversation_id: id,
          read_public_seq: read,
          delivered_public_seq: delivered,
        }),
      );
    }
    function typing(id: string, active: boolean) {
      socket!.send(
        JSON.stringify({ type: "typing.updated", conversation_id: id, active }),
      );
    }
    receipt(oldId, "203");
    typing(oldId, true);
    await expect(frame.locator(".message.visitor small")).toHaveText("Read");
    await expect(frame.locator(".typing-status")).toBeVisible();

    let eventsHeld = false,
      historyHeld = false;
    const eventsGate = new Promise<void>((resolve) => {
      releaseEvents = resolve;
    });
    const historyGate = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    const lateBody = "Old reply whose event response is delayed";
    await visitor.route(`**/conversations/${oldId}/events?*`, async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      if (
        !eventsHeld &&
        data.items.some((e: any) => e.payload.message?.body === lateBody)
      ) {
        eventsHeld = true;
        await eventsGate;
      }
      await route.fulfill({ response });
    });
    await visitor.route(
      `**/conversations/${oldId}/messages?*`,
      async (route) => {
        const response = await route.fetch();
        const data = await response.json();
        expect(data.items.some((m: any) => m.body === oldBody)).toBe(true);
        historyHeld = true;
        await historyGate;
        await route.fulfill({ response });
      },
    );
    const reply = await staffContext.request.post(
      `${base}/conversations/${oldId}/messages`,
      {
        headers: h,
        data: {
          client_message_id: randomUUID(),
          body: lateBody,
          expected_version: visible.conversation.version,
          attachment_ids: [],
          visibility: "public",
        },
      },
    );
    expect(reply.status()).toBe(201);
    const latest = await reply.json();
    const closed = await staffContext.request.post(
      `${base}/conversations/${oldId}/status`,
      {
        headers: h,
        data: {
          status: "resolved",
          expected_version: latest.conversation.version,
        },
      },
    );
    expect(closed.ok()).toBe(true);
    await expect.poll(() => eventsHeld).toBe(true);
    await frame
      .getByRole("button", { name: "Previous messages", exact: true })
      .click();
    await expect.poll(() => historyHeld).toBe(true);
    await visitor.route(`**/conversations/${oldId}/messages`, async (route) => {
      if (route.request().method() === "POST")
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "NEW_CONVERSATION_REQUIRED" },
          }),
        });
      else await route.continue();
    });
    const newCursors: string[] = [];
    visitor.on("request", (r) => {
      const url = new URL(r.url());
      if (
        /\/widget\/conversations\/[^/]+\/events$/.test(url.pathname) &&
        !url.pathname.includes(oldId)
      )
        newCursors.push(url.searchParams.get("cursor")!);
    });
    const followup = "New conversation first question";
    const next = await send(followup, "/api/v1/widget/conversations");
    const newId = next.conversation.id;
    expect(newId).not.toBe(oldId);
    expect(next.message.public_seq).toBe("1");
    await expect(frame.locator(".message.optimistic")).toHaveCount(0);
    // These checks also run on RED, exposing peer leakage independently of history.
    await expect.soft(frame.locator(".typing-status")).toHaveCount(0);
    releaseHistory();
    await expect.soft(frame.getByText(oldBody, { exact: true })).toHaveCount(0);
    releaseEvents();
    await expect.poll(() => newCursors.length).toBeGreaterThan(0);
    expect.soft(newCursors[0]).toBe("0");
    await expect.soft(frame.locator(".message p")).toHaveText([followup]);
    await expect.soft(frame.locator(".message.visitor small")).toHaveCount(0);
    await expect.soft(frame.locator(".csat")).toHaveCount(0);
    receipt(oldId, "999");
    typing(oldId, true);
    // A following current-conversation frame is an ordering barrier for old frames.
    receipt(newId, "0", "1");
    await expect
      .soft(frame.locator(".message.visitor small"))
      .toHaveText("Delivered");
    await expect.soft(frame.locator(".typing-status")).toHaveCount(0);
    receipt(newId, "1");
    await expect
      .soft(frame.locator(".message.visitor small"))
      .toHaveText("Read");
    receipt(newId, "0");
    typing(newId, true);
    await expect(frame.locator(".typing-status")).toBeVisible();
    await expect
      .soft(frame.locator(".message.visitor small"))
      .toHaveText("Read");
    typing(newId, false);
    await expect(frame.locator(".typing-status")).toHaveCount(0);
    const list = await (
      await staffContext.request.get(`${base}/conversations?site_id=${site.id}`)
    ).json();
    expect(list.items.map((c: any) => c.id).sort()).toEqual(
      [oldId, newId].sort(),
    );
    const stored = await (
      await staffContext.request.get(`${base}/conversations/${newId}/messages`)
    ).json();
    expect(stored.items).toHaveLength(1);
    expect(stored.items[0].body).toBe(followup);
    expect(stored.items[0].client_message_id).toBe(
      next.message.client_message_id,
    );
  } finally {
    releaseHistory();
    releaseEvents();
    await visitorContext.close();
    await staffContext.close();
  }
});
