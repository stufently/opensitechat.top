import { test, expect, type Page, type Response } from "@playwright/test";

const fixtureUrl = "http://localhost:6433/privacy-test/fixture";
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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
  post: (url: string) => Promise<{ json: () => Promise<PrivacyFixture> }>;
}) {
  return (await request.post(fixtureUrl)).json();
}

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/");
  await page
    .locator("select")
    .filter({ has: page.locator("option[value='ru']") })
    .first()
    .selectOption("en");
  await page.getByRole("textbox", { name: "Email", exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Inbox", level: 1 }),
  ).toBeVisible();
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

function finiteResponse(
  page: Page,
  match: (response: Response) => boolean,
  timeoutMs = 15000,
) {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectWait: (error: Error) => void = () => {};
  let detach = () => {};
  const promise = new Promise<Response>((resolve, reject) => {
    rejectWait = reject;
    const onResponse = (response: Response) => {
      if (settled) return;
      let matched = false;
      try {
        matched = match(response);
      } catch {
        matched = false;
      }
      if (!matched) return;
      settled = true;
      if (timer) clearTimeout(timer);
      page.off("response", onResponse);
      resolve(response);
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

async function withTimeout<T>(promise: Promise<T>, label: string, ms = 15000) {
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

test("stale reset 401 cannot disable the replacement session", async ({
  page,
  request,
}) => {
  const fixture = await privacyFixture(request);
  const site = await page.context().newPage();
  const fetchHold = gate();
  const responseHold = gate();
  const entered = gate();
  const snapshot = gate();
  const tails: Promise<unknown>[] = [];
  const waits: ReturnType<typeof finiteResponse>[] = [];
  const evidence = {
    resetStatus: 0,
    resetBody: false,
    holds: 0,
    sessionStatus: 0,
    sessionBody: false,
  };
  const arm = (wait: ReturnType<typeof finiteResponse>) => {
    waits.push(wait);
    return wait;
  };
  try {
    const created = arm(
      finiteResponse(
        site,
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/v1/widget/conversations" &&
          response.ok(),
      ),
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
    const createdResponse = await created.promise;
    const createdBody = (await createdResponse.json()) as {
      conversation?: { id?: string };
    };
    const conversationId = createdBody.conversation?.id;
    expect(conversationId).toMatch(uuid);

    await signIn(page, fixture.email, fixture.password);
    const detail = await page.request.get(
      `/api/v1/workspaces/${fixture.workspace}/conversations/${conversationId}`,
    );
    expect(detail.ok()).toBeTruthy();
    const conversation = (await detail.json()) as { visitor_id?: string };
    expect(conversation.visitor_id).toMatch(uuid);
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

    await site.evaluate(() => {
      const seen: { id?: string; error: string }[] = [];
      Reflect.set(window, "__oscResetResults", () =>
        seen.map((row) => ({ ...row })),
      );
      window.addEventListener("message", (event) => {
        const data = event.data as {
          type?: string;
          id?: unknown;
          error?: unknown;
        };
        if (
          !data ||
          data.type !== "osc:result" ||
          typeof data.error !== "string"
        )
          return;
        const row: { id?: string; error: string } = { error: data.error };
        if (typeof data.id === "string") row.id = data.id;
        seen.push(row);
      });
    });

    await site.route("**/api/v1/widget/reset", async (route) => {
      const task = (async () => {
        if (route.request().method() !== "POST") {
          await route.continue();
          return;
        }
        entered.release();
        await fetchHold.promise;
        const upstream = await route.fetch();
        const status = upstream.status();
        const body = await upstream.text();
        evidence.resetStatus = status;
        try {
          JSON.parse(body);
          evidence.resetBody = true;
        } catch {
          evidence.resetBody = false;
        }
        evidence.holds += 1;
        snapshot.release();
        await responseHold.promise;
        const contentType =
          upstream.headers()["content-type"] ?? "application/json";
        await route.fulfill({ status, contentType, body });
      })();
      tails.push(task.catch(() => undefined));
      await task;
    });

    await frame
      .getByRole("button", { name: "Start a new session", exact: true })
      .click();
    await withTimeout(entered.promise, "reset handler was not entered");

    const replacementSession = arm(
      finiteResponse(
        site,
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/v1/widget/sessions" &&
          response.ok(),
        20000,
      ),
    );
    const accepted = arm(
      finiteResponse(
        page,
        (response) => {
          const url = new URL(response.url());
          return (
            response.request().method() === "DELETE" &&
            url.pathname ===
              `/api/v1/workspaces/${fixture.workspace}/visitors/${conversation.visitor_id}`
          );
        },
        20000,
      ),
    );
    await form
      .getByRole("checkbox", { name: "I understand this is permanent" })
      .check();
    await form
      .getByLabel("Confirm your password", { exact: true })
      .fill(fixture.password);
    await form
      .getByRole("button", { name: "Delete visitor", exact: true })
      .click();
    const removed = await accepted.promise;
    expect(removed.status()).toBe(202);
    await expect(
      page.getByText("Deletion completed.", { exact: true }),
    ).toBeVisible({ timeout: 20000 });

    fetchHold.release();
    await withTimeout(snapshot.promise, "reset 401 was not held");
    expect(evidence).toMatchObject({
      resetStatus: 401,
      resetBody: true,
      holds: 1,
    });

    const sessionResponse = await replacementSession.promise;
    evidence.sessionStatus = sessionResponse.status();
    const sessionOk = await sessionResponse
      .json()
      .then(
        (data: { token?: unknown }) =>
          typeof data?.token === "string" && data.token.length > 0,
      )
      .catch(() => false);
    evidence.sessionBody = sessionOk;
    expect(evidence.sessionStatus).toBeGreaterThanOrEqual(200);
    expect(evidence.sessionStatus).toBeLessThan(300);
    expect(evidence.sessionBody).toBe(true);
    await expect(
      frame.getByText("Widget barrier visitor", { exact: true }),
    ).toHaveCount(0);
    await expect(
      frame.getByText("Chat is currently unavailable.", { exact: true }),
    ).toHaveCount(0);
    const textbox = frame.getByRole("textbox", {
      name: "Write a message…",
      exact: true,
    });
    const send = frame.getByRole("button", { name: "Send", exact: true });
    await expect(textbox).toBeEnabled({ timeout: 15000 });
    await textbox.fill("x");
    await expect(send).toBeEnabled({ timeout: 15000 });
    await textbox.fill("");

    responseHold.release();
    await expect
      .poll(async () =>
        site.evaluate(() => {
          const read = Reflect.get(window, "__oscResetResults");
          const rows =
            typeof read === "function" ? (read() as { error?: string }[]) : [];
          return rows.some((row) => row.error === "SESSION_CHANGED");
        }),
      )
      .toBe(true);
    await site.waitForTimeout(300);
    await textbox.fill("Session after reset");
    await expect(send).toBeEnabled({ timeout: 15000 });
    const renewed = arm(
      finiteResponse(
        site,
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/v1/widget/conversations",
      ),
    );
    await send.click();
    const renewedResponse = await renewed.promise;
    expect(renewedResponse.status()).toBe(201);
    const renewedBody = (await renewedResponse.json()) as {
      conversation?: { id?: string };
    };
    await expect(
      frame.getByText("Session after reset", { exact: true }),
    ).toBeVisible();
    await expect(
      frame.getByText("Widget barrier visitor", { exact: true }),
    ).toHaveCount(0);
    expect(renewedBody.conversation?.id).toMatch(uuid);
    expect(renewedBody.conversation?.id).not.toBe(conversationId);
    const renewedDetail = await page.request.get(
      `/api/v1/workspaces/${fixture.workspace}/conversations/${renewedBody.conversation?.id}`,
    );
    expect(renewedDetail.status()).toBeGreaterThanOrEqual(200);
    expect(renewedDetail.status()).toBeLessThan(300);
    const renewedConversation = (await renewedDetail.json()) as {
      visitor_id?: string;
    };
    expect(renewedConversation.visitor_id).toMatch(uuid);
    expect(renewedConversation.visitor_id).not.toBe(conversation.visitor_id);
  } finally {
    fetchHold.release();
    responseHold.release();
    entered.release();
    snapshot.release();
    for (const wait of waits) wait.cancel();
    await Promise.all(tails);
    await Promise.all(waits.map((wait) => wait.done));
    await site.unroute("**/api/v1/widget/reset").catch(() => undefined);
    await site.close().catch(() => undefined);
  }
});

test("reset disables the composer while its request is pending", async ({
  page,
  request,
}) => {
  const fixture = await privacyFixture(request);
  const site = await page.context().newPage();
  const fetchHold = gate();
  const responseHold = gate();
  const entered = gate();
  const snapshot = gate();
  const tails: Promise<unknown>[] = [];
  const waits: ReturnType<typeof finiteResponse>[] = [];
  const evidence = { resetStatus: 0, resetToken: false, holds: 0 };
  const arm = (wait: ReturnType<typeof finiteResponse>) => {
    waits.push(wait);
    return wait;
  };
  try {
    const created = arm(
      finiteResponse(
        site,
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/v1/widget/conversations" &&
          response.ok(),
      ),
    );
    await site.goto(`http://localhost:6433/?site=${fixture.site_key}`);
    await site.waitForFunction(
      () =>
        typeof (window as unknown as { OpenSiteChat?: { reset?: unknown } })
          .OpenSiteChat?.reset === "function",
    );
    const frame = site.frameLocator('iframe[title="OpenSiteChat support"]');
    await frame
      .getByRole("button", { name: "Chat with us", exact: true })
      .click();
    const textbox = frame.getByRole("textbox", {
      name: "Write a message…",
      exact: true,
    });
    const send = frame.getByRole("button", { name: "Send", exact: true });
    await textbox.fill("Widget barrier visitor");
    await send.click();
    await expect(
      frame.getByText("Widget barrier visitor", { exact: true }),
    ).toBeVisible();
    const createdResponse = await created.promise;
    const createdBody = (await createdResponse.json()) as {
      conversation?: { id?: string };
    };
    const conversationId = createdBody.conversation?.id;
    expect(conversationId).toMatch(uuid);

    await signIn(page, fixture.email, fixture.password);
    const detail = await page.request.get(
      `/api/v1/workspaces/${fixture.workspace}/conversations/${conversationId}`,
    );
    expect(detail.ok()).toBeTruthy();
    const conversation = (await detail.json()) as { visitor_id?: string };
    expect(conversation.visitor_id).toMatch(uuid);

    await site.route("**/api/v1/widget/reset", async (route) => {
      const task = (async () => {
        if (route.request().method() !== "POST") {
          await route.continue();
          return;
        }
        entered.release();
        await fetchHold.promise;
        const upstream = await route.fetch();
        const status = upstream.status();
        const body = await upstream.text();
        evidence.resetStatus = status;
        try {
          const parsed = JSON.parse(body) as { token?: unknown };
          evidence.resetToken =
            typeof parsed.token === "string" && parsed.token.length > 0;
        } catch {
          evidence.resetToken = false;
        }
        evidence.holds += 1;
        snapshot.release();
        await responseHold.promise;
        const contentType =
          upstream.headers()["content-type"] ?? "application/json";
        await route.fulfill({ status, contentType, body });
      })();
      tails.push(task.catch(() => undefined));
      await task;
    });

    const reset = frame.getByRole("button", {
      name: "Start a new session",
      exact: true,
    });
    await expect(reset).toBeEnabled();
    await textbox.fill("Draft before reset");
    await expect(send).toBeEnabled();
    await reset.click();
    await withTimeout(entered.promise, "reset handler was not entered");
    await expect(textbox).toBeDisabled();
    await expect(textbox).toHaveValue("Draft before reset");
    await expect(send).toBeDisabled();

    const config = arm(
      finiteResponse(
        site,
        (response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname === "/api/v1/widget/config" &&
          response.ok(),
      ),
    );
    const recent = arm(
      finiteResponse(
        site,
        (response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname ===
            "/api/v1/widget/conversations/recent" &&
          response.ok(),
      ),
    );
    responseHold.release();
    fetchHold.release();
    await withTimeout(snapshot.promise, "reset 200 was not held");
    expect(evidence).toMatchObject({
      resetStatus: 200,
      resetToken: true,
      holds: 1,
    });
    await config.promise;
    await recent.promise;
    await expect(textbox).toBeEnabled({ timeout: 15000 });
    await expect(
      frame.getByText("Widget barrier visitor", { exact: true }),
    ).toHaveCount(0);
    await textbox.fill("Session after reset");
    await expect(send).toBeEnabled({ timeout: 15000 });
    const renewed = arm(
      finiteResponse(
        site,
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/v1/widget/conversations",
      ),
    );
    await send.click();
    const renewedResponse = await renewed.promise;
    expect(renewedResponse.status()).toBe(201);
    const renewedBody = (await renewedResponse.json()) as {
      conversation?: { id?: string };
    };
    await expect(
      frame.getByText("Session after reset", { exact: true }),
    ).toBeVisible();
    await expect(
      frame.getByText("Widget barrier visitor", { exact: true }),
    ).toHaveCount(0);
    await expect(
      frame.getByText("Draft before reset", { exact: true }),
    ).toHaveCount(0);
    expect(renewedBody.conversation?.id).toMatch(uuid);
    expect(renewedBody.conversation?.id).not.toBe(conversationId);
    const renewedDetail = await page.request.get(
      `/api/v1/workspaces/${fixture.workspace}/conversations/${renewedBody.conversation?.id}`,
    );
    expect(renewedDetail.status()).toBeGreaterThanOrEqual(200);
    expect(renewedDetail.status()).toBeLessThan(300);
    const renewedConversation = (await renewedDetail.json()) as {
      visitor_id?: string;
    };
    expect(renewedConversation.visitor_id).toMatch(uuid);
    expect(renewedConversation.visitor_id).not.toBe(conversation.visitor_id);
  } finally {
    fetchHold.release();
    responseHold.release();
    entered.release();
    snapshot.release();
    for (const wait of waits) wait.cancel();
    await Promise.all(tails);
    await Promise.all(waits.map((wait) => wait.done));
    await site.unroute("**/api/v1/widget/reset").catch(() => undefined);
    await site.close().catch(() => undefined);
  }
});
