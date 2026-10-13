import { test, expect } from "@playwright/test";

test("owner can open privacy settings in English and Russian", async ({
  page,
  request,
}) => {
  const fixture = await (
    await request.get("http://localhost:6433/fixture")
  ).json();
  await page.goto("/");
  await page
    .getByRole("textbox", { name: "Email", exact: true })
    .fill(fixture.email);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("link", { name: "Privacy", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Privacy", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("combobox", { name: "Language", exact: true })
    .selectOption("ru");
  await expect(
    page.getByRole("heading", { name: "Приватность", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Сохранить срок", exact: true }),
  ).toBeEnabled();
});
