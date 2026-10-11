import { test, expect } from "@playwright/test";
import webPush from "web-push";

test("operator controls availability, quiet hours and versioned working hours with unavailable channels disabled", async ({
  browser,
  request,
}, testInfo) => {
  const holiday =
    (
      {
        chromium: "2026-12-25",
        firefox: "2026-12-26",
        webkit: "2026-12-27",
      } as Record<string, string>
    )[testInfo.project.name] ?? "2026-12-28";
  const f = await (await request.get("http://localhost:6433/fixture")).json();
  const context = await browser.newContext();
  try {
    const serviceWorker = await context.request.get(
      "http://localhost:6432/notifications-sw.js",
    );
    expect(serviceWorker.status()).toBe(200);
    expect(serviceWorker.headers()["content-type"]).toContain("javascript");
    const page = await context.newPage();
    await page.goto("/");
    await page
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(f.email);
    await page.getByLabel("Password", { exact: true }).fill(f.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page
      .getByRole("link", { name: "Notifications", exact: true })
      .click({ timeout: 3000 });
    await expect(
      page.getByRole("heading", { name: "Notification preferences" }),
    ).toBeVisible();
    await expect(
      page.getByLabel("Email notifications", { exact: true }),
    ).toBeDisabled();
    await expect(
      page.getByRole("button", {
        name: "Enable browser notifications",
        exact: true,
      }),
    ).toBeDisabled();
    const availability = page.getByRole("button", {
      name: "Operator availability",
      exact: true,
    });
    await expect(availability).toHaveAttribute("aria-pressed", "false");
    await availability.click();
    await expect(availability).toHaveAttribute("aria-pressed", "true");
    await availability.click();
    await expect(availability).toHaveAttribute("aria-pressed", "false");
    await page.getByLabel("Quiet hours", { exact: true }).check();
    await page
      .getByLabel("Quiet hours timezone", { exact: true })
      .fill("Europe/Berlin");
    await page.getByLabel("Quiet hours start", { exact: true }).fill("22:00");
    await page.getByLabel("Quiet hours end", { exact: true }).fill("08:00");
    await page
      .getByRole("button", { name: "Save preferences", exact: true })
      .click();
    await expect(
      page.getByText("Preferences saved", { exact: true }),
    ).toBeVisible();
    await page
      .getByLabel("Schedule site", { exact: true })
      .selectOption(f.site);
    await page
      .getByLabel("Schedule timezone", { exact: true })
      .fill("America/New_York");
    for (const day of [
      "Tuesday",
      "Wednesday",
      "Thursday",
      "Friday",
      "Saturday",
      "Sunday",
    ])
      await page.getByLabel(`${day} open`, { exact: true }).uncheck();
    await page.getByLabel("Monday start", { exact: true }).fill("09:00");
    await page.getByLabel("Monday end", { exact: true }).fill("17:00");
    await page.getByLabel("Exception date", { exact: true }).fill(holiday);
    await page
      .getByRole("button", { name: "Add closed day", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Save working hours", exact: true })
      .click();
    await expect(
      page.getByText("Working hours saved", { exact: true }),
    ).toBeVisible();
    const pref = await (
      await context.request.get(
        `/api/v1/workspaces/${f.workspace}/notifications`,
      )
    ).json();
    expect(pref.quiet_hours).toEqual({
      timezone: "Europe/Berlin",
      start: "22:00",
      end: "08:00",
    });
    const schedule = await (
      await context.request.get(
        `/api/v1/workspaces/${f.workspace}/sites/${f.site}/schedule`,
      )
    ).json();
    expect(schedule).toMatchObject({
      timezone: "America/New_York",
      weekly: [{ day: 1, start: "09:00", end: "17:00" }],
      exceptions: expect.arrayContaining([{ date: holiday, intervals: [] }]),
    });
  } finally {
    await context.close().catch(() => {});
  }
});

test("a notification link selects an authorized workspace and keeps it after navigation", async ({
  browser,
  request,
}) => {
  const f = await (await request.get("http://localhost:6433/fixture")).json();
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto("/");
    await page
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(f.email);
    await page.getByLabel("Password", { exact: true }).fill(f.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(
      page.getByRole("link", { name: "Notifications", exact: true }),
    ).toBeVisible();
    await page.goto(`/inbox?workspace_id=${f.second_workspace}`);
    await expect(
      page.getByRole("combobox", { name: "Workspace name", exact: true }),
    ).toHaveValue(f.second_workspace);
    await page
      .getByRole("link", { name: "Notifications", exact: true })
      .click();
    await expect(
      page.getByRole("combobox", { name: "Workspace name", exact: true }),
    ).toHaveValue(f.second_workspace);
    await page.reload();
    await expect(
      page.getByRole("combobox", { name: "Workspace name", exact: true }),
    ).toHaveValue(f.second_workspace);
    await page.goto(`/inbox?workspace_id=${f.second_workspace}`);
    await page
      .getByRole("combobox", { name: "Workspace name", exact: true })
      .selectOption(f.workspace);
    await expect(
      page.getByRole("combobox", { name: "Workspace name", exact: true }),
    ).toHaveValue(f.workspace);
  } finally {
    await context.close().catch(() => {});
  }
});

test("push permission requires a click and the browser subscription excludes expirationTime", async ({
  browser,
  request,
}) => {
  const f = await (await request.get("http://localhost:6433/fixture")).json();
  const context = await browser.newContext();
  const vapid = webPush.generateVAPIDKeys();
  let submitted: unknown;
  try {
    await context.addInitScript(() => {
      let calls = 0;
      Object.defineProperty(window, "Notification", {
        value: {
          permission: "default",
          async requestPermission() {
            calls++;
            return "granted";
          },
        },
        configurable: true,
      });
      Object.defineProperty(window, "PushManager", {
        value: class {},
        configurable: true,
      });
      Object.defineProperty(window, "oscPermissionCalls", { get: () => calls });
      const registration = {
        pushManager: {
          async getSubscription() {
            return null;
          },
          async subscribe() {
            return {
              toJSON() {
                return {
                  endpoint:
                    "https://fcm.googleapis.com/fcm/send/browser-fixture",
                  expirationTime: null,
                  keys: { p256dh: "browser-key", auth: "browser-auth" },
                };
              },
            };
          },
        },
      };
      Object.defineProperty(navigator, "serviceWorker", {
        value: {
          async register() {
            return registration;
          },
          ready: Promise.resolve(registration),
        },
        configurable: true,
      });
    });
    await context.route(
      `**/api/v1/workspaces/${f.workspace}/notifications`,
      async (route) => {
        const response = await route.fetch();
        const data = await response.json();
        await route.fulfill({
          response,
          json: {
            ...data,
            capabilities: { email: false, push: true },
            vapid_public_key: vapid.publicKey,
          },
        });
      },
    );
    await context.route(
      `**/api/v1/workspaces/${f.workspace}/notifications/subscriptions`,
      async (route) => {
        submitted = route.request().postDataJSON();
        await route.fulfill({
          status: 201,
          json: { id: "fake-browser-subscription" },
        });
      },
    );
    const page = await context.newPage();
    await page.goto("/");
    await page
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(f.email);
    await page.getByLabel("Password", { exact: true }).fill(f.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page
      .getByRole("link", { name: "Notifications", exact: true })
      .click();
    const button = page.getByRole("button", {
      name: "Enable browser notifications",
      exact: true,
    });
    await expect(button).toBeEnabled();
    expect(
      await page.evaluate(() => Reflect.get(window, "oscPermissionCalls")),
    ).toBe(0);
    await button.click();
    await expect
      .poll(() => submitted)
      .toEqual({
        endpoint: "https://fcm.googleapis.com/fcm/send/browser-fixture",
        keys: { p256dh: "browser-key", auth: "browser-auth" },
      });
    expect(
      await page.evaluate(() => Reflect.get(window, "oscPermissionCalls")),
    ).toBe(1);
    await expect(
      page.getByLabel("Browser notifications", { exact: true }),
    ).toBeChecked();
  } finally {
    await context.close().catch(() => {});
  }
});
