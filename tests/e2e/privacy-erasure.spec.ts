import { test, expect, type Page, type Response } from "@playwright/test";

const fixtureUrl = "http://localhost:6433/privacy-test/fixture";

type PrivacyFixture = {
  email: string;
  password: string;
  workspace: string;
  site: string;
  site_key: string;
  visitor_id: string;
  conversation_id: string;
  agent: { email: string; password: string; membership_id: string };
};

async function privacyFixture(request: {
  post: (
    url: string,
    options?: { data?: unknown },
  ) => Promise<{ ok: () => boolean; json: () => Promise<PrivacyFixture> }>;
}) {
  return (await request.post(fixtureUrl)).json();
}

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const erased = "Privacy held erased text";
const hole = "Privacy first hole";
const retainedAfter = "Privacy retained after hole";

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

function finiteResponse(
  page: Page,
  match: (response: Response) => boolean | Promise<boolean>,
  timeoutMs = 20000,
) {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectWait: (error: Error) => void = () => {};
  let detach = () => {};
  const promise = new Promise<Response>((resolve, reject) => {
    rejectWait = reject;
    const onResponse = (response: Response) => {
      void (async () => {
        if (settled) return;
        let matched = false;
        try {
          matched = await match(response);
        } catch {
          matched = false;
        }
        if (settled || !matched) return;
        settled = true;
        if (timer) clearTimeout(timer);
        page.off("response", onResponse);
        resolve(response);
      })();
    };
    detach = () => page.off("response", onResponse);
    page.on("response", onResponse);
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      page.off("response", onResponse);
      reject(new Error("timed out waiting for a response"));
    }, timeoutMs);
  });
  return {
    promise,
    done: promise.catch(() => undefined),
    cancel() {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      detach();
      rejectWait(new Error("cancelled response wait"));
    },
  };
}

async function withTimeout<T>(promise: Promise<T>, label: string, ms = 20000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type RangeProof = {
  state: string;
  visibility_epoch: number;
  history_floor: string;
  public_retention_floor: string;
  seqs: string[];
};

async function historySeed(
  request: {
    post: (
      url: string,
      options?: { data?: unknown },
    ) => Promise<{ ok: () => boolean; json: () => Promise<unknown> }>;
  },
  workspace: string,
  conversation: string,
) {
  const response = await request.post(
    "http://localhost:6433/privacy-test/history-seed",
    { data: { workspace_id: workspace, conversation_id: conversation } },
  );
  expect(response.ok()).toBeTruthy();
}

async function historyRange(
  request: {
    post: (
      url: string,
      options?: { data?: unknown },
    ) => Promise<{ ok: () => boolean; json: () => Promise<RangeProof> }>;
  },
  workspace: string,
  conversation: string,
  step: 1 | 2,
  seqs: string[],
  epoch: number,
) {
  const response = await request.post(
    "http://localhost:6433/privacy-test/history-range",
    {
      data: { workspace_id: workspace, conversation_id: conversation, step },
    },
  );
  expect(response.ok()).toBeTruthy();
  const proof = await response.json();
  expect(proof.state).toBe("completed");
  expect(proof.visibility_epoch).toBeGreaterThan(epoch);
  expect(proof.history_floor).toBe("0");
  expect(proof.public_retention_floor).toBe("0");
  expect(proof.seqs).toEqual(seqs);
  return proof;
}

function routeClosed(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /aborted|closed|disposed|already handled|Target closed/i.test(message);
}

function messageBodies(raw: string) {
  const parsed = JSON.parse(raw) as {
    items?: { payload?: { message?: { body?: string } } }[];
  };
  return (parsed.items ?? []).flatMap((item) =>
    typeof item.payload?.message?.body === "string"
      ? [item.payload.message.body]
      : [],
  );
}

async function signIn(
  page: Page,
  email: string,
  password: string,
  locale: "en" | "ru",
) {
  await page.goto("/");
  await page
    .locator("select")
    .filter({ has: page.locator("option[value='ru']") })
    .first()
    .selectOption(locale);
  const copy =
    locale === "ru"
      ? {
          email: "Email",
          password: "Пароль",
          signin: "Войти",
          inbox: "Входящие",
        }
      : {
          email: "Email",
          password: "Password",
          signin: "Sign in",
          inbox: "Inbox",
        };
  await page
    .getByRole("textbox", { name: copy.email, exact: true })
    .fill(email);
  await page.getByLabel(copy.password, { exact: true }).fill(password);
  await page.getByRole("button", { name: copy.signin, exact: true }).click();
  await expect(
    page.getByRole("heading", { name: copy.inbox, level: 1 }),
  ).toBeVisible();
}

async function openPrivacy(page: Page, locale: "en" | "ru") {
  const name = locale === "ru" ? "Приватность" : "Privacy";
  await page.getByRole("link", { name, exact: true }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
}

test("retention decrease shows the 14 day warning in English and Russian", async ({
  page,
  request,
}) => {
  for (const locale of ["en", "ru"] as const) {
    const fixture = await privacyFixture(request);
    const copy =
      locale === "en"
        ? {
            days: "Days to keep each message",
            save: "Save retention",
            delay:
              "A shorter retention period starts only after 14 days. The current period stays in force until then.",
            pending: (days: number) => `A change to ${days} days is waiting.`,
            exportCopy:
              "Save an archive before you shorten retention or delete data.",
          }
        : {
            days: "Сколько дней хранить каждое сообщение",
            save: "Сохранить срок",
            delay:
              "Укороченный срок начинает действовать только через 14 дней. До этого работает текущий срок.",
            pending: (days: number) => `Изменение на ${days} дн. ещё ждёт.`,
            exportCopy:
              "Сохраните архив до сокращения срока хранения или удаления данных.",
          };
    await signIn(page, fixture.email, fixture.password, locale);
    await openPrivacy(page, locale);
    const days = page.getByLabel(copy.days, { exact: true });
    const current = Number(await days.inputValue());
    const next = current > 1 ? current - 1 : 1;
    await days.fill(String(next));
    await page.getByRole("button", { name: copy.save, exact: true }).click();
    await expect(page.getByText(copy.delay, { exact: true })).toBeVisible();
    await expect(
      page.getByText(copy.pending(next), { exact: false }),
    ).toBeVisible();
    await expect(
      page.getByText(
        `${copy.exportCopy} ${locale === "en" ? "Archives and transfer" : "Архивы и перенос"}`,
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("main").getByRole("link", {
        name: locale === "en" ? "Archives and transfer" : "Архивы и перенос",
        exact: true,
      }),
    ).toHaveAttribute("href", "/portability");
    await page.context().clearCookies();
    await page.goto("/");
  }
});

test("wrong password is rejected and the current password is cleared before the response", async ({
  page,
  request,
}) => {
  const fixture = await privacyFixture(request);
  await signIn(page, fixture.email, fixture.password, "en");
  await openPrivacy(page, "en");
  const form = page
    .getByRole("heading", { name: "Delete workspace", exact: true })
    .locator("..");
  await form
    .getByRole("checkbox", { name: "I understand this is permanent" })
    .check();
  await form
    .getByLabel("Confirm your password", { exact: true })
    .fill("not-the-account-password");
  await form
    .getByRole("button", { name: "Delete workspace", exact: true })
    .click();
  await expect(
    page.getByText("The password was not accepted.", { exact: true }),
  ).toBeVisible();
  await expect(page).not.toHaveURL(/\/deletion-jobs\//);

  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await page.route("**/api/v1/workspaces/*", async (route) => {
      const url = new URL(route.request().url());
      const parts = url.pathname.split("/").filter(Boolean);
      if (route.request().method() !== "DELETE" || parts.length !== 4) {
        await route.continue();
        return;
      }
      await expect(
        form.getByLabel("Confirm your password", { exact: true }),
      ).toHaveValue("");
      await held;
      await route.continue();
    });
    await form
      .getByRole("checkbox", { name: "I understand this is permanent" })
      .check();
    await form
      .getByLabel("Confirm your password", { exact: true })
      .fill(fixture.password);
    const submitted = form
      .getByRole("button", { name: "Delete workspace", exact: true })
      .click();
    await expect(
      form.getByLabel("Confirm your password", { exact: true }),
    ).toHaveValue("");
    release();
    await submitted;
    await expect(
      page.getByRole("heading", { name: "Deletion progress", exact: true }),
    ).toBeVisible();
  } finally {
    release();
    await page.unroute("**/api/v1/workspaces/*").catch(() => undefined);
  }
});

test("deleting the only workspace reaches a completed account job after refresh", async ({
  page,
  request,
}) => {
  const fixture = await privacyFixture(request);
  await signIn(page, fixture.email, fixture.password, "en");
  await openPrivacy(page, "en");
  const form = page
    .getByRole("heading", { name: "Delete workspace", exact: true })
    .locator("..");
  await form
    .getByRole("checkbox", { name: "I understand this is permanent" })
    .check();
  await form
    .getByLabel("Confirm your password", { exact: true })
    .fill(fixture.password);
  await form
    .getByRole("button", { name: "Delete workspace", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Deletion progress", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Deletion completed.", { exact: true }),
  ).toBeVisible({
    timeout: 20000,
  });
  await expect(
    page.getByText("Status: Completed", { exact: false }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Deletion progress", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Deletion completed.", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Delete workspace", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: "Privacy", exact: true }),
  ).toHaveCount(0);
});

test("visitor deletion clears the widget session and reset can send as a new visitor", async ({
  page,
  request,
}) => {
  const fixture = await privacyFixture(request);
  const site = await page.context().newPage();
  try {
    const created = site.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/v1/widget/conversations" &&
        response.ok(),
    );
    await site.goto(`http://localhost:6433/?site=${fixture.site_key}`);
    const frame = site.frameLocator('iframe[title="OpenSiteChat support"]');
    await frame
      .getByRole("button", { name: "Chat with us", exact: true })
      .click();
    await frame
      .getByRole("textbox", { name: "Write a message…", exact: true })
      .fill("Widget barrier visitor");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      frame.getByText("Widget barrier visitor", { exact: true }),
    ).toBeVisible();
    const createdBody = (await (await created).json()) as {
      conversation?: { id?: string };
    };
    const conversationId = createdBody.conversation?.id;
    expect(conversationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    await signIn(page, fixture.email, fixture.password, "en");
    const detail = await page.request.get(
      `/api/v1/workspaces/${fixture.workspace}/conversations/${conversationId}`,
    );
    expect(detail.ok()).toBeTruthy();
    const conversation = (await detail.json()) as { visitor_id?: string };
    expect(conversation.visitor_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(conversation.visitor_id).not.toBe(fixture.visitor_id);
    await page.goto(`/inbox?conversation_id=${conversationId}`);
    await expect(
      page.getByText("Widget barrier visitor", { exact: true }).first(),
    ).toBeVisible();
    await page
      .getByText("Widget barrier visitor", { exact: true })
      .first()
      .click();
    await page.getByRole("button", { name: "Contact", exact: true }).click();
    const form = page
      .getByRole("heading", { name: "Delete visitor", exact: true })
      .locator("..");
    await expect(form).toBeVisible();
    const accepted = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === "DELETE" &&
        url.pathname ===
          `/api/v1/workspaces/${fixture.workspace}/visitors/${conversation.visitor_id}`
      );
    });
    await form
      .getByRole("checkbox", { name: "I understand this is permanent" })
      .check();
    await form
      .getByLabel("Confirm your password", { exact: true })
      .fill(fixture.password);
    await form
      .getByRole("button", { name: "Delete visitor", exact: true })
      .click();
    const removed = await accepted;
    expect(removed.status()).toBe(202);
    const job = (await removed.json()) as { id?: string; state?: string };
    expect(job.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(job.state).not.toBe("completed");
    await expect(
      page.getByRole("heading", { name: "Deletion progress", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Deletion completed.", { exact: true }),
    ).toBeVisible({
      timeout: 20000,
    });

    await expect(
      frame.getByText("Widget barrier visitor", { exact: true }),
    ).toHaveCount(0);
    const reset = frame.getByRole("button", {
      name: "Start a new session",
      exact: true,
    });
    await expect(reset).toBeEnabled();
    const renewed = site.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/v1/widget/conversations" &&
        response.ok(),
    );
    await reset.click();
    await frame
      .getByRole("textbox", { name: "Write a message…", exact: true })
      .fill("Session after reset");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      frame.getByText("Session after reset", { exact: true }),
    ).toBeVisible();
    await expect(
      frame.getByText("Widget barrier visitor", { exact: true }),
    ).toHaveCount(0);
    const renewedBody = (await (await renewed).json()) as {
      conversation?: { id?: string };
    };
    expect(renewedBody.conversation?.id).toBeTruthy();
    expect(renewedBody.conversation?.id).not.toBe(conversationId);
    const renewedDetail = await page.request.get(
      `/api/v1/workspaces/${fixture.workspace}/conversations/${renewedBody.conversation?.id}`,
    );
    expect(renewedDetail.ok()).toBeTruthy();
    const renewedConversation = (await renewedDetail.json()) as {
      visitor_id?: string;
    };
    expect(renewedConversation.visitor_id).toBeTruthy();
    expect(renewedConversation.visitor_id).not.toBe(conversation.visitor_id);
  } finally {
    await site.close();
  }
});

test("a revoked agent has no owner deletion controls", async ({
  page,
  request,
}) => {
  const fixture = await privacyFixture(request);
  await signIn(page, fixture.agent.email, fixture.agent.password, "en");
  await expect(
    page.getByRole("link", { name: "Privacy", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Delete workspace", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Delete visitor", exact: true }),
  ).toHaveCount(0);
  const revoked = await request.post(
    "http://localhost:6433/privacy-test/revoke",
    {
      data: { membership_id: fixture.agent.membership_id },
    },
  );
  expect(revoked.ok()).toBeTruthy();
  await page.reload();
  await expect(
    page.getByRole("link", { name: "Privacy", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Delete workspace", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Delete visitor", exact: true }),
  ).toHaveCount(0);
  await page.goto("/privacy");
  await expect(
    page.getByRole("heading", { name: "Delete workspace", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Delete workspace", exact: true }),
  ).toHaveCount(0);
});

test("dashboard held conversation history across two range barriers cannot reinsert removed text", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const fixture = await privacyFixture(request);
  await historySeed(request, fixture.workspace, fixture.conversation_id);
  const releaseHold = gate();
  const ready = gate();
  const epoch0 = gate();
  const hinted = gate();
  const waits: ReturnType<typeof finiteResponse>[] = [];
  const tails: Promise<unknown>[] = [];
  const pending: Promise<unknown>[] = [];
  const heldDone = gate();
  const snapshot = gate();
  let epochTarget = 0;
  let detach = () => {};
  const eventsPath = `/api/v1/workspaces/${fixture.workspace}/conversations/${fixture.conversation_id}/events`;
  const onSocket = (socket: {
    on: (
      event: "framereceived",
      handler: (frame: { payload: string | Buffer }) => void,
    ) => void;
  }) => {
    socket.on("framereceived", (frame) => {
      let packet: {
        type?: string;
        conversation_id?: string;
        visibility_epoch?: number;
        retention_floor?: string;
        public_retention_floor?: string;
      };
      try {
        packet = JSON.parse(String(frame.payload));
      } catch {
        return;
      }
      if (
        packet.conversation_id &&
        packet.conversation_id !== fixture.conversation_id
      )
        return;
      if (packet.type === "ready") ready.release();
      if (packet.type !== "history.truncated") return;
      const epoch = Number(packet.visibility_epoch);
      if (epoch === 0) epoch0.release();
      if (epoch >= epochTarget && epochTarget > 0) hinted.release();
    });
  };
  page.on("websocket", onSocket);
  detach = () => page.off("websocket", onSocket);
  let captured = "";
  try {
    await signIn(page, fixture.email, fixture.password, "en");
    await page.goto(`/inbox?conversation_id=${fixture.conversation_id}`);
    await page
      .getByText("Privacy fixture visitor", { exact: true })
      .first()
      .click();
    await withTimeout(ready.promise, "dashboard socket ready");
    await withTimeout(epoch0.promise, "dashboard history epoch 0");
    for (const body of ["Privacy fixture visitor", hole, erased, retainedAfter])
      await expect(page.getByText(body, { exact: true }).first()).toBeVisible();
    let held = false;
    await page.route(`**${eventsPath}*`, async (route) => {
      const task = (async () => {
        const url = new URL(route.request().url());
        if (
          url.pathname !== eventsPath ||
          url.searchParams.get("cursor") !== "0" ||
          held
        ) {
          await route.continue();
          return;
        }
        held = true;
        try {
          const response = await route.fetch();
          const body = await response.text();
          if (response.status() !== 200 || !body.includes(erased)) {
            captured = "";
            throw new Error("stale events omitted the erased text");
          }
          captured = body;
          snapshot.release();
          await releaseHold.promise;
          try {
            await route.fulfill({ response, body });
          } catch (error) {
            if (!routeClosed(error)) throw error;
          }
        } finally {
          heldDone.release();
        }
      })();
      tails.push(task.catch((error: unknown) => error));
      await task;
    });
    const first = historyRange(
      request,
      fixture.workspace,
      fixture.conversation_id,
      1,
      ["1", "3", "4"],
      0,
    );
    const firstDone = first.catch(() => undefined);
    pending.push(firstDone);
    await withTimeout(snapshot.promise, "dashboard stale history");
    const firstProof = await first;
    const stale = messageBodies(captured);
    expect(stale).toEqual(
      expect.arrayContaining([
        "Privacy fixture visitor",
        erased,
        retainedAfter,
      ]),
    );
    expect(stale).not.toContain(hole);
    epochTarget = firstProof.visibility_epoch + 1;
    const fresh = finiteResponse(
      page,
      async (response) => {
        const url = new URL(response.url());
        if (
          response.request().method() !== "GET" ||
          url.pathname !== eventsPath ||
          response.status() !== 200
        )
          return false;
        const bodies = messageBodies(await response.text());
        return (
          bodies.includes("Privacy fixture visitor") &&
          bodies.includes(retainedAfter) &&
          !bodies.includes(erased) &&
          !bodies.includes(hole)
        );
      },
      30000,
    );
    waits.push(fresh);
    await historyRange(
      request,
      fixture.workspace,
      fixture.conversation_id,
      2,
      ["1", "4"],
      firstProof.visibility_epoch,
    );
    await withTimeout(hinted.promise, "dashboard history epoch 2");
    const freshBody = await (
      await withTimeout(fresh.promise, "dashboard fresh history")
    ).text();
    const kept = messageBodies(freshBody);
    expect(kept).toEqual(
      expect.arrayContaining(["Privacy fixture visitor", retainedAfter]),
    );
    expect(kept).not.toContain(erased);
    expect(kept).not.toContain(hole);
    await expect(page.getByText(erased, { exact: true })).toHaveCount(0);
    await expect(
      page.getByText("Privacy fixture visitor", { exact: true }).first(),
    ).toBeVisible();
    await expect(
      page.getByText(retainedAfter, { exact: true }).first(),
    ).toBeVisible();
    releaseHold.release();
    await withTimeout(heldDone.promise, "dashboard held route");
    await Promise.all(tails);
    await expect(page.getByText(erased, { exact: true })).toHaveCount(0);
    await expect(
      page.getByText("Privacy fixture visitor", { exact: true }).first(),
    ).toBeVisible();
    await expect(
      page.getByText(retainedAfter, { exact: true }).first(),
    ).toBeVisible();
  } finally {
    releaseHold.release();
    ready.release();
    epoch0.release();
    hinted.release();
    snapshot.release();
    heldDone.release();
    detach();
    for (const wait of waits) wait.cancel();
    await Promise.all(pending);
    await Promise.all(tails);
    await Promise.all(waits.map((wait) => wait.done));
    await page.unroute(`**${eventsPath}*`).catch(() => undefined);
  }
});

test("widget held history across two range barriers cannot reinsert removed text", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const fixture = await privacyFixture(request);
  const site = await page.context().newPage();
  const releaseHold = gate();
  const ready = gate();
  const epoch0 = gate();
  const hinted = gate();
  const waits: ReturnType<typeof finiteResponse>[] = [];
  const tails: Promise<unknown>[] = [];
  const pending: Promise<unknown>[] = [];
  const heldDone = gate();
  const snapshot = gate();
  let epochTarget = 0;
  let conversationId = "";
  let watch = false;
  let eventsPattern = "";
  let detach = () => {};
  const onSocket = (socket: {
    on: (
      event: "framereceived",
      handler: (frame: { payload: string | Buffer }) => void,
    ) => void;
  }) => {
    socket.on("framereceived", (frame) => {
      if (!watch) return;
      let packet: {
        type?: string;
        conversation_id?: string;
        visibility_epoch?: number;
      };
      try {
        packet = JSON.parse(String(frame.payload));
      } catch {
        return;
      }
      if (packet.conversation_id && packet.conversation_id !== conversationId)
        return;
      if (packet.type === "ready") ready.release();
      if (packet.type !== "history.truncated") return;
      const epoch = Number(packet.visibility_epoch);
      if (epoch === 0) epoch0.release();
      if (epoch >= epochTarget && epochTarget > 0) hinted.release();
    });
  };
  site.on("websocket", onSocket);
  detach = () => site.off("websocket", onSocket);
  let captured = "";
  try {
    const created = finiteResponse(
      site,
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/v1/widget/conversations" &&
        response.status() === 201,
    );
    waits.push(created);
    await site.goto(`http://localhost:6433/?site=${fixture.site_key}`);
    const frame = site.frameLocator('iframe[title="OpenSiteChat support"]');
    await frame
      .getByRole("button", { name: "Chat with us", exact: true })
      .click();
    await frame
      .getByRole("textbox", { name: "Write a message…", exact: true })
      .fill("Widget barrier visitor");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    const createdBody = (await (
      await withTimeout(created.promise, "widget conversation")
    ).json()) as {
      conversation?: { id?: string };
    };
    conversationId = createdBody.conversation?.id ?? "";
    expect(conversationId).toMatch(uuid);
    await historySeed(request, fixture.workspace, conversationId);
    const eventsPath = `/api/v1/widget/conversations/${conversationId}/events`;
    watch = true;
    await site.reload();
    await frame
      .getByRole("button", { name: "Chat with us", exact: true })
      .click();
    await withTimeout(ready.promise, "widget socket ready");
    await withTimeout(epoch0.promise, "widget history epoch 0");
    for (const body of ["Widget barrier visitor", hole, erased, retainedAfter])
      await expect(frame.getByText(body, { exact: true })).toBeVisible();
    let held = false;
    eventsPattern = `**${eventsPath}*`;
    await site.route(eventsPattern, async (route) => {
      const task = (async () => {
        const url = new URL(route.request().url());
        if (
          url.pathname !== eventsPath ||
          url.searchParams.get("cursor") !== "0" ||
          held
        ) {
          await route.continue();
          return;
        }
        held = true;
        try {
          const response = await route.fetch();
          const body = await response.text();
          if (response.status() !== 200 || !body.includes(erased)) {
            captured = "";
            throw new Error("stale events omitted the erased text");
          }
          captured = body;
          snapshot.release();
          await releaseHold.promise;
          try {
            await route.fulfill({ response, body });
          } catch (error) {
            if (!routeClosed(error)) throw error;
          }
        } finally {
          heldDone.release();
        }
      })();
      tails.push(task.catch((error: unknown) => error));
      await task;
    });
    const first = historyRange(
      request,
      fixture.workspace,
      conversationId,
      1,
      ["1", "3", "4"],
      0,
    );
    const firstDone = first.catch(() => undefined);
    pending.push(firstDone);
    await withTimeout(snapshot.promise, "widget stale history");
    const firstProof = await first;
    const stale = messageBodies(captured);
    expect(stale).toEqual(
      expect.arrayContaining(["Widget barrier visitor", erased, retainedAfter]),
    );
    expect(stale).not.toContain(hole);
    epochTarget = firstProof.visibility_epoch + 1;
    const fresh = finiteResponse(
      site,
      async (response) => {
        const url = new URL(response.url());
        if (
          response.request().method() !== "GET" ||
          url.pathname !== eventsPath ||
          response.status() !== 200
        )
          return false;
        const bodies = messageBodies(await response.text());
        return (
          bodies.includes("Widget barrier visitor") &&
          bodies.includes(retainedAfter) &&
          !bodies.includes(erased) &&
          !bodies.includes(hole)
        );
      },
      30000,
    );
    waits.push(fresh);
    await historyRange(
      request,
      fixture.workspace,
      conversationId,
      2,
      ["1", "4"],
      firstProof.visibility_epoch,
    );
    await withTimeout(hinted.promise, "widget history epoch 2");
    const freshBody = await (
      await withTimeout(fresh.promise, "widget fresh history")
    ).text();
    const kept = messageBodies(freshBody);
    expect(kept).toEqual(
      expect.arrayContaining(["Widget barrier visitor", retainedAfter]),
    );
    expect(kept).not.toContain(erased);
    expect(kept).not.toContain(hole);
    await expect(frame.getByText(erased, { exact: true })).toHaveCount(0);
    await expect(
      frame.getByText("Widget barrier visitor", { exact: true }),
    ).toBeVisible();
    await expect(frame.getByText(retainedAfter, { exact: true })).toBeVisible();
    releaseHold.release();
    await withTimeout(heldDone.promise, "widget held route");
    await Promise.all(tails);
    await expect(frame.getByText(erased, { exact: true })).toHaveCount(0);
    await expect(
      frame.getByText("Widget barrier visitor", { exact: true }),
    ).toBeVisible();
    await expect(frame.getByText(retainedAfter, { exact: true })).toBeVisible();
    const sent = finiteResponse(
      site,
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname ===
          `/api/v1/widget/conversations/${conversationId}/messages` &&
        response.status() === 201,
    );
    waits.push(sent);
    await frame
      .getByRole("textbox", { name: "Write a message…", exact: true })
      .fill("Visitor after barriers");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await withTimeout(sent.promise, "widget continuation");
    await expect(
      frame.getByText("Visitor after barriers", { exact: true }),
    ).toBeVisible();
    await expect(frame.getByText(erased, { exact: true })).toHaveCount(0);
  } finally {
    releaseHold.release();
    ready.release();
    epoch0.release();
    hinted.release();
    snapshot.release();
    heldDone.release();
    detach();
    for (const wait of waits) wait.cancel();
    await Promise.all(pending);
    await Promise.all(tails);
    await Promise.all(waits.map((wait) => wait.done));
    if (eventsPattern) await site.unroute(eventsPattern).catch(() => undefined);
    await site.close().catch(() => undefined);
  }
});
