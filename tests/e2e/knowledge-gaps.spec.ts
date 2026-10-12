import { test, expect } from "@playwright/test";

for (const locale of ["en", "ru"] as const)
  test(`a knowledge gap creates a manually answered unpublished FAQ (${locale})`, async ({
    page,
    request,
  }, info) => {
    const fixture = await (
      await request.get("http://localhost:6433/fixture")
    ).json();
    await page.goto("/");
    await page
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(fixture.email);
    await page.getByLabel("Password", { exact: true }).fill(fixture.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("heading", { name: /^Inbox/ })).toBeVisible();
    if (locale === "ru")
      await page.getByRole("combobox", { name: "Language" }).selectOption("ru");
    await page.route("**/sites/*/knowledge/gaps", (route) =>
      route.fulfill({
        json: {
          window_days: 30,
          topics: [{ topic: "shipping", count: 3 }],
          truncated: false,
        },
      }),
    );
    const labels =
      locale === "en"
        ? {
            nav: "Knowledge",
            region: "Knowledge gaps",
            draft: "Create FAQ draft",
            title: "Title",
            content: "Content",
            save: "Save draft",
            published: "Published",
            publish: "Publish version",
            question: "How do shipping and tracking work?",
          }
        : {
            nav: "База знаний",
            region: "Пробелы в знаниях",
            draft: "Создать FAQ-черновик",
            title: "Заголовок",
            content: "Содержание",
            save: "Сохранить черновик",
            published: "Опубликован",
            publish: "Опубликовать версию",
            question: "Как работают доставка и отслеживание?",
          };
    await page.getByRole("link", { name: labels.nav, exact: true }).click();
    await page
      .getByRole("region", { name: labels.region })
      .getByRole("button", { name: labels.draft, exact: true })
      .click();
    const titleInput = page.getByRole("textbox", {
      name: labels.title,
      exact: true,
    });
    await expect(titleInput).toHaveValue(labels.question);
    await expect(
      page.getByRole("textbox", { name: labels.content, exact: true }),
    ).toHaveValue("");
    const title = `Gap FAQ ${locale} ${info.project.name}`;
    await titleInput.fill(title);
    await page
      .getByRole("textbox", { name: labels.content, exact: true })
      .fill(
        `Administrator verified shipping answer ${locale} ${info.project.name}.`,
      );
    const staged = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/knowledge/versions"),
    );
    await page.getByRole("button", { name: labels.save, exact: true }).click();
    const response = await staged;
    expect(response.status()).toBe(201);
    expect((await response.json()).source).toMatchObject({
      kind: "faq",
      published: false,
    });
    const card = page.locator("article.site-card").filter({ hasText: title });
    await expect(card.getByText(labels.published, { exact: true })).toHaveCount(
      0,
    );
    await card
      .getByRole("button", { name: labels.publish, exact: true })
      .click();
    await expect(
      card.getByText(labels.published, { exact: true }),
    ).toBeVisible();
  });
