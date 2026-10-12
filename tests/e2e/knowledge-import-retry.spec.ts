import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";

test("an unavailable import status can be refreshed without reimporting", async ({
  page,
  request,
}) => {
  const fixture = await (
    await request.get("http://localhost:6433/fixture")
  ).json();
  const id = randomUUID();
  const prefix = `/api/v1/workspaces/${fixture.workspace}/sites/${fixture.site}`;
  await page.addInitScript(
    ({ key, id }) => localStorage.setItem(key, JSON.stringify([id])),
    { key: `osc:knowledge-imports:${prefix}`, id },
  );
  let attempts = 0;
  await page.route(`**${prefix}/knowledge/imports/${id}`, (route) => {
    attempts++;
    return attempts === 1
      ? route.fulfill({ status: 503, json: { error: { code: "UNAVAILABLE" } } })
      : route.fulfill({
          json: { id, state: "ready", title: "Recovered import" },
        });
  });
  await page.goto("/");
  await page
    .getByRole("textbox", { name: "Email", exact: true })
    .fill(fixture.email);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: /^Inbox/ })).toBeVisible();
  await page.getByRole("link", { name: "Knowledge", exact: true }).click();
  await expect(
    page.getByText(
      "Import status is unavailable. Refresh or ask an administrator.",
    ),
  ).toBeVisible();
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(
    page.getByText("Draft ready — review before publishing", { exact: true }),
  ).toBeVisible();
  expect(attempts).toBe(2);
});
