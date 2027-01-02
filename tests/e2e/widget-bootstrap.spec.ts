import { randomUUID } from "node:crypto";
import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";

const headers = { origin: "http://localhost:6432" };
async function fixture(request: APIRequestContext) {
  const response = await request.get("http://localhost:6433/fixture");
  expect(response.status()).toBe(200);
  const value = await response.json();
  const login = await request.post("/api/auth/sign-in/email", {
    headers,
    data: { email: value.email, password: value.password },
  });
  expect(login.status()).toBe(200);
  return value;
}

test("Send waits for held real recent restoration and preserves the typed draft", async ({
  page,
  request,
}) => {
  const f = await fixture(request);
  let release: (() => void) | undefined;
  try {
    await page.goto("http://localhost:6433");
    const widget = page.frameLocator('iframe[title="OpenSiteChat support"]');
    await widget.getByRole("button", { name: "Chat with us" }).click();
    const textbox = widget.getByRole("textbox", { name: "Write a message…" });
    const send = widget.getByRole("button", { name: "Send", exact: true });
    const first = `Bootstrap original ${randomUUID()}`;
    await textbox.fill(first);
    const created = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/v1/widget/conversations",
    );
    await send.click();
    const initial = await (await created).json();
    await expect(widget.getByText(first, { exact: true })).toBeVisible();
    await expect(textbox).toHaveValue("");
    const base = `/api/v1/workspaces/${f.workspace}/conversations`;
    const current = await (
      await request.get(`${base}/${initial.conversation.id}`)
    ).json();
    const closed = await request.post(
      `${base}/${initial.conversation.id}/status`,
      {
        headers,
        data: { status: "resolved", expected_version: current.version },
      },
    );
    expect(closed.status()).toBe(200);
    let snapshotReady!: () => void;
    const snapshot = new Promise<void>((resolve) => {
      snapshotReady = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let armed = true;
    await page.route("**/api/v1/widget/conversations/recent", async (route) => {
      if (!armed) return route.continue();
      armed = false;
      const response = await route.fetch();
      expect((await response.json()).conversation.id).toBe(
        initial.conversation.id,
      );
      snapshotReady();
      await hold;
      await route.fulfill({ response });
    });
    await page.reload();
    await snapshot;
    await widget.getByRole("button", { name: "Chat with us" }).click();
    const draft = `Bootstrap retained draft ${randomUUID()}`;
    await textbox.fill(draft);
    await expect(send).toBeDisabled({ timeout: 10000 });
    let writes = 0;
    page.on("request", (req) => {
      if (
        req.method() === "POST" &&
        /\/api\/v1\/widget\/conversations(?:\/[^/]+\/messages)?$/.test(
          new URL(req.url()).pathname,
        )
      )
        writes++;
    });
    await textbox.evaluate((element) =>
      element.closest("form")!.requestSubmit(),
    );
    // Wait for browser effects and network dispatch while the genuine response stays held.
    await page.waitForTimeout(300);
    expect(writes).toBe(0);
    await expect(textbox).toHaveValue(draft);
    release!();
    await expect(send).toBeEnabled({ timeout: 10000 });
    await expect(textbox).toHaveValue(draft);
    await expect(widget.getByText(first, { exact: true })).toBeVisible();
    const posted = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname ===
          `/api/v1/widget/conversations/${initial.conversation.id}/messages`,
    );
    await send.click();
    const response = await posted;
    expect(response.ok()).toBe(true);
    const command = response.request().postDataJSON();
    expect(command.body).toBe(draft);
    expect(command.client_message_id).toMatch(/^[0-9a-f-]{36}$/i);
    await expect(widget.getByText(draft, { exact: true })).toHaveCount(1);
    const reopened = await (
      await request.get(`${base}/${initial.conversation.id}`)
    ).json();
    expect(reopened.status).toBe("open");
    const list = await (await request.get(base)).json();
    expect(
      list.items.filter((item: any) => item.visitor_id === reopened.visitor_id),
    ).toHaveLength(1);
    expect(writes).toBe(1);
  } finally {
    release?.();
  }
});

test("reset during held recent restoration cannot restore the retired visitor", async ({
  page,
  request,
}) => {
  await fixture(request);
  let release: (() => void) | undefined;
  try {
    await page.goto("http://localhost:6433");
    const widget = page.frameLocator('iframe[title="OpenSiteChat support"]');
    await widget.getByRole("button", { name: "Chat with us" }).click();
    const textbox = widget.getByRole("textbox", { name: "Write a message…" });
    const send = widget.getByRole("button", { name: "Send", exact: true });
    const old = `Retired bootstrap history ${randomUUID()}`;
    await textbox.fill(old);
    await send.click();
    await expect(widget.getByText(old, { exact: true })).toBeVisible();
    await expect(textbox).toHaveValue("");
    let snapshotReady!: () => void;
    const snapshot = new Promise<void>((resolve) => {
      snapshotReady = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let armed = true;
    await page.route("**/api/v1/widget/conversations/recent", async (route) => {
      if (!armed) return route.continue();
      armed = false;
      const response = await route.fetch();
      expect((await response.json()).conversation).toBeTruthy();
      snapshotReady();
      await hold;
      await route.fulfill({ response });
    });
    await page.reload();
    await snapshot;
    await widget.getByRole("button", { name: "Chat with us" }).click();
    await textbox.fill("Old identity draft");
    await page.evaluate(() => Reflect.get(window, "OpenSiteChat").reset());
    await expect(textbox).toHaveValue("");
    const fresh = `Fresh bootstrap identity ${randomUUID()}`;
    await textbox.fill(fresh);
    await expect(send).toBeEnabled({ timeout: 10000 });
    release!();
    await page.waitForTimeout(300);
    await expect(widget.getByText(old, { exact: true })).toHaveCount(0);
    await expect(textbox).toHaveValue(fresh);
    const created = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/v1/widget/conversations",
    );
    await send.click();
    expect((await created).status()).toBe(201);
    await expect(widget.getByText(fresh, { exact: true })).toHaveCount(1);
    await expect(widget.getByText(old, { exact: true })).toHaveCount(0);
  } finally {
    release?.();
  }
});

test("identify restores while old history is held and retired cleanup cannot release fresh history", async ({
  page,
  request,
}) => {
  const f = await fixture(request);
  let releaseOld: (() => void) | undefined;
  let releaseFresh: (() => void) | undefined;
  let sockets = 0;
  let replacementReady = false;
  let replacementHead = "0";
  page.on("websocket", (socket) => {
    const index = ++sockets;
    socket.on("framereceived", (frame) => {
      const packet = JSON.parse(String(frame.payload));
      if (index > 1 && packet.type === "ready") replacementReady = true;
      if (index > 1 && packet.type === "cursor")
        replacementHead = packet.public_seq;
    });
  });
  try {
    await page.goto("http://localhost:6433");
    const widget = page.frameLocator('iframe[title="OpenSiteChat support"]');
    await widget.getByRole("button", { name: "Chat with us" }).click();
    const textbox = widget.getByRole("textbox", { name: "Write a message…" });
    const send = widget.getByRole("button", { name: "Send", exact: true });
    const original = `Identify attached history ${randomUUID()}`;
    await textbox.fill(original);
    const created = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/v1/widget/conversations",
    );
    await send.click();
    const initial = await (await created).json();
    await expect(textbox).toHaveValue("");
    await expect(widget.getByText(original, { exact: true })).toHaveCount(1);
    // The real initial catch-up completes before arming the retired read.
    await textbox.fill("Prepare retired read");
    await expect(send).toBeEnabled();
    let oldSnapshotReady!: () => void;
    const oldSnapshot = new Promise<void>((resolve) => {
      oldSnapshotReady = resolve;
    });
    const oldHold = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    let freshSnapshotReady!: () => void;
    const freshSnapshot = new Promise<void>((resolve) => {
      freshSnapshotReady = resolve;
    });
    const freshHold = new Promise<void>((resolve) => {
      releaseFresh = resolve;
    });
    let phase: "old" | "pass" | "fresh" = "old";
    let freshReads = 0;
    let countFresh = false;
    await page.route(
      "**/api/v1/widget/conversations/*/events?*",
      async (route) => {
        if (countFresh) freshReads++;
        const captured = phase;
        if (captured === "pass") return route.continue();
        phase = "pass";
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        if (captured === "old") {
          oldSnapshotReady();
          await oldHold;
        } else {
          freshSnapshotReady();
          await freshHold;
        }
        await route.fulfill({ response });
      },
    );
    await send.click();
    await oldSnapshot;
    const assertion = await (
      await request.get("http://localhost:6433/assertion")
    ).json();
    const identified = await page.evaluate(
      (value) => Reflect.get(window, "OpenSiteChat").identify(value),
      assertion,
    );
    expect(identified.history_policy).toBe("attached");
    await expect.poll(() => replacementReady, { timeout: 10000 }).toBe(true);
    await expect
      .poll(() => BigInt(replacementHead), { timeout: 10000 })
      .toBeGreaterThan(0n);
    await expect(widget.getByText(original, { exact: true })).toHaveCount(1);
    // Fresh catch-up remains held when the retired callback reaches its finally.
    const fresh = `Fresh identified message ${randomUUID()}`;
    await textbox.fill(fresh);
    await expect(send).toBeEnabled();
    phase = "fresh";
    countFresh = true;
    await send.click();
    await freshSnapshot;
    await expect(textbox).toHaveValue("");
    releaseOld!();
    await page.waitForTimeout(300);
    const base = `/api/v1/workspaces/${f.workspace}/conversations/${initial.conversation.id}`;
    const current = await (await request.get(base)).json();
    const replyBody = `Drain after retired cleanup ${randomUUID()}`;
    const reply = await request.post(`${base}/messages`, {
      headers,
      data: {
        body: replyBody,
        client_message_id: randomUUID(),
        attachment_ids: [],
        expected_version: current.version,
      },
    });
    expect(reply.status()).toBe(201);
    const accepted = await reply.json();
    await expect
      .poll(() => BigInt(replacementHead), { timeout: 10000 })
      .toBeGreaterThanOrEqual(BigInt(accepted.message.public_seq));
    await page.waitForTimeout(300);
    expect(freshReads).toBe(1);
    await expect(widget.getByText(replyBody, { exact: true })).toHaveCount(0);
    const draft = `Fresh retained composer ${randomUUID()}`;
    await textbox.fill(draft);
    releaseFresh!();
    await expect(widget.getByText(replyBody, { exact: true })).toHaveCount(1);
    await expect(widget.getByText(fresh, { exact: true })).toHaveCount(1);
    await expect(widget.getByText(original, { exact: true })).toHaveCount(1);
    await expect(textbox).toHaveValue(draft);
    await expect(send).toBeEnabled();
    expect(freshReads).toBeGreaterThan(1);
  } finally {
    releaseOld?.();
    releaseFresh?.();
  }
});

test("failed initial history keeps Send blocked until the real retry completes", async ({
  page,
  request,
}) => {
  await fixture(request);
  let release: (() => void) | undefined;
  try {
    await page.goto("http://localhost:6433");
    const widget = page.frameLocator('iframe[title="OpenSiteChat support"]');
    await widget.getByRole("button", { name: "Chat with us" }).click();
    const textbox = widget.getByRole("textbox", { name: "Write a message…" });
    const send = widget.getByRole("button", { name: "Send", exact: true });
    const original = `History retry original ${randomUUID()}`;
    await textbox.fill(original);
    await send.click();
    await expect(widget.getByText(original, { exact: true })).toBeVisible();
    await expect(textbox).toHaveValue("");
    let retryReady!: () => void;
    const retry = new Promise<void>((resolve) => {
      retryReady = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    let armed = false;
    await page.route("**/api/v1/widget/conversations/recent", async (route) => {
      const response = await route.fetch();
      expect((await response.json()).conversation).toBeTruthy();
      armed = true;
      await route.fulfill({ response });
    });
    await page.route(
      "**/api/v1/widget/conversations/*/events?*",
      async (route) => {
        if (!armed) return route.continue();
        reads++;
        if (reads === 1) return route.abort("failed");
        if (reads > 2) return route.continue();
        const response = await route.fetch();
        retryReady();
        await hold;
        await route.fulfill({ response });
      },
    );
    await page.reload();
    await widget.getByRole("button", { name: "Chat with us" }).click();
    const draft = `Retained through failed history ${randomUUID()}`;
    await textbox.fill(draft);
    await retry;
    await expect(send).toBeDisabled({ timeout: 10000 });
    await expect(textbox).toHaveValue(draft);
    release!();
    await expect(send).toBeEnabled({ timeout: 10000 });
    await expect(textbox).toHaveValue(draft);
    await expect(widget.getByText(original, { exact: true })).toBeVisible();
    expect(reads).toBeGreaterThanOrEqual(2);
  } finally {
    release?.();
  }
});

async function seedVisitor(
  guest: APIRequestContext,
  site_key: string,
  body: string,
) {
  const session = await guest.post("/api/v1/widget/sessions", {
    headers: { origin: "http://localhost:6433" },
    data: { site_key },
  });
  expect(session.status()).toBe(201);
  const created = await guest.post("/api/v1/widget/conversations", {
    headers: {
      ...headers,
      authorization: `Bearer ${(await session.json()).token}`,
      "idempotency-key": randomUUID(),
    },
    data: {
      first_message: {
        client_message_id: randomUUID(),
        body,
        attachment_ids: [],
      },
    },
  });
  expect(created.status()).toBe(201);
  return (await created.json()).conversation;
}

async function sendViaWidget(page: Page, body: string) {
  await page.goto("http://localhost:6433");
  const widget = page.frameLocator('iframe[title="OpenSiteChat support"]');
  await widget.getByRole("button", { name: "Chat with us" }).click();
  await widget.getByRole("textbox", { name: "Write a message…" }).fill(body);
  const created = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/v1/widget/conversations",
  );
  await widget.getByRole("button", { name: "Send", exact: true }).click();
  return (await (await created).json()).conversation;
}

test.describe
  .serial("fixture Owner capacity remains canonical across scenario boundaries", () => {
    let assigned: string[] = [];
    let unassigned: string;
    test("one scenario can fill the real capacity of five without fixture cleanup", async ({
      browser,
      request,
    }) => {
      const f = await fixture(request);
      assigned = [];
      const { site_key } = await (
        await request.get("http://localhost:6433/assertion")
      ).json();
      const base = `/api/v1/workspaces/${f.workspace}/conversations`;
      for (let index = 0; index < 6; index++) {
        const context = await browser.newContext();
        try {
          const body = `Capacity visitor ${index} ${randomUUID()}`;
          // Only the visitor at the limit and the one after cleanup need a real UI.
          const conversation =
            index < 5
              ? await seedVisitor(context.request, site_key, body)
              : await sendViaWidget(await context.newPage(), body);
          const beforeReply = await (
            await request.get(`${base}/${conversation.id}`)
          ).json();
          const reply = await request.post(
            `${base}/${conversation.id}/messages`,
            {
              headers,
              data: {
                client_message_id: randomUUID(),
                body: "Canonical capacity reply",
                attachment_ids: [],
                expected_version: beforeReply.version,
              },
            },
          );
          if (index < 5) {
            expect(reply.status(), await reply.text()).toBe(201);
            assigned.push(conversation.id);
            if (index === 0) {
              const latest = await (
                await request.get(`${base}/${conversation.id}`)
              ).json();
              expect(
                (
                  await request.post(`${base}/${conversation.id}/status`, {
                    headers,
                    data: {
                      status: "pending",
                      expected_version: latest.version,
                    },
                  })
                ).status(),
              ).toBe(200);
            }
          } else {
            unassigned = conversation.id;
            expect(reply.status()).toBe(409);
            expect((await reply.json()).error.code).toBe("AGENT_CAPACITY");
          }
        } finally {
          await context.close();
        }
      }
    });
    test("next fixture boundary resolves only prior Owner load and restores capacity", async ({
      page,
      request,
    }) => {
      const f = await fixture(request);
      expect(assigned).toHaveLength(5);
      const untouched = await (
        await request.get(
          `/api/v1/workspaces/${f.workspace}/conversations/${unassigned}`,
        )
      ).json();
      expect(untouched.status).toBe("open");
      expect(untouched.assignee_id).toBeNull();
      const base = `/api/v1/workspaces/${f.workspace}/conversations`;
      for (const id of assigned) {
        const current = await (await request.get(`${base}/${id}`)).json();
        expect(current.status).toBe("resolved");
        const history = await (
          await request.get(`${base}/${id}/events?cursor=0`)
        ).json();
        expect(
          history.items.some(
            (event: any) =>
              event.type === "conversation.status_changed" &&
              event.payload.status === "resolved",
          ),
        ).toBe(true);
      }
      const conversation = await sendViaWidget(
        page,
        `After capacity boundary ${randomUUID()}`,
      );
      const beforeReply = await (
        await request.get(`${base}/${conversation.id}`)
      ).json();
      expect(
        (
          await request.post(`${base}/${conversation.id}/messages`, {
            headers,
            data: {
              client_message_id: randomUUID(),
              body: "Capacity restored canonically",
              attachment_ids: [],
              expected_version: beforeReply.version,
            },
          })
        ).status(),
      ).toBe(201);
    });
  });
