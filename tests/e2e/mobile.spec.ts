import { test, expect } from "@playwright/test";
test("Russian mobile dashboard keeps navigation and published knowledge usable", async ({
  browser,
  request,
}) => {
  const f = await (await request.get("http://localhost:6433/fixture")).json();
  const context = await browser.newContext({
    viewport: { width: 320, height: 844 },
    locale: "ru-RU",
  });
  const page = await context.newPage();
  try {
    await page.goto("/");
    await page.getByRole("combobox", { name: "Language" }).selectOption("ru");
    await page
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(f.email);
    await page.getByLabel("Пароль", { exact: true }).fill(f.password);
    await page.getByRole("button", { name: "Войти", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: /^Входящие/ }),
    ).toBeVisible();
    await page.getByRole("link", { name: "База знаний", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "База знаний", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Использование CLI учитывается в вызовах.", {
        exact: false,
      }),
    ).toBeVisible();
    await expect(
      page.getByText("Support hours", { exact: true }),
    ).toBeVisible();
    const supportHours = page.getByRole("article").filter({
      has: page.getByRole("heading", { name: "Support hours", exact: true }),
    });
    await supportHours
      .getByRole("button", { name: "Редактировать", exact: true })
      .click();
    await expect(
      page.getByRole("textbox", { name: "Содержание", exact: true }),
    ).toHaveValue("Support hours are Monday–Friday, 09:00–17:00 UTC.");
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  } finally {
    await context.close().catch(() => {});
  }
});
