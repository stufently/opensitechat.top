import { test, expect } from "@playwright/test";

for (const locale of ["en", "ru"] as const)
  test(`knowledge candidates preserve publication and history (${locale})`, async ({
    page,
    request,
  }, info) => {
    const f = await (await request.get("http://localhost:6433/fixture")).json();
    await page.goto("/");
    await page
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(f.email);
    await page.getByLabel("Password", { exact: true }).fill(f.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("heading", { name: /^Inbox/ })).toBeVisible();
    const labels =
      locale === "en"
        ? {
            nav: "Knowledge",
            title: "Title",
            body: "Content",
            save: "Save draft",
            publish: "Publish version",
            edit: "Edit source",
            versions: "Version history",
            unpublish: "Unpublish",
            remove: "Delete source",
            published: "Published",
            draft: "Draft",
          }
        : {
            nav: "База знаний",
            title: "Заголовок",
            body: "Содержание",
            save: "Сохранить черновик",
            publish: "Опубликовать версию",
            edit: "Редактировать",
            versions: "История версий",
            unpublish: "Снять с публикации",
            remove: "Удалить источник",
            published: "Опубликован",
            draft: "Черновик",
          };
    if (locale === "ru")
      await page.getByRole("combobox", { name: "Language" }).selectOption("ru");
    await page.getByRole("link", { name: labels.nav, exact: true }).click();
    const title = `Version fixture ${locale} ${info.project.name}`;
    await page
      .getByRole("textbox", { name: labels.title, exact: true })
      .fill(title);
    await page
      .getByRole("textbox", { name: labels.body, exact: true })
      .fill("Support hours old published content.");
    await page.getByRole("button", { name: labels.save, exact: true }).click();
    const card = page
      .locator("article.site-card")
      .filter({ hasText: title })
      .filter({
        has: page.getByRole("button", { name: labels.versions, exact: true }),
      });
    await expect(card.getByText(labels.draft, { exact: true })).toBeVisible();
    await card
      .getByRole("button", { name: labels.publish, exact: true })
      .click();
    await expect(
      card.getByText(labels.published, { exact: true }),
    ).toBeVisible();
    await expect(
      card.getByRole("button", { name: labels.publish, exact: true }),
    ).toHaveCount(0);
    await card.getByRole("button", { name: labels.edit, exact: true }).click();
    await expect(
      page.getByRole("heading", { name: labels.edit, exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("textbox", { name: labels.body, exact: true }),
    ).toHaveValue("Support hours old published content.");
    await page
      .getByRole("textbox", { name: labels.body, exact: true })
      .fill("Support hours new candidate content.");
    await page.getByRole("button", { name: labels.save, exact: true }).click();
    await expect(
      card.getByRole("button", { name: labels.publish, exact: true }),
    ).toBeVisible();
    await expect(
      card.getByText(labels.published, { exact: true }),
    ).toBeVisible();
    await card
      .getByRole("button", { name: labels.versions, exact: true })
      .click();
    await expect(
      page.getByText("Support hours old published content.", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Support hours new candidate content.", { exact: true }),
    ).toBeVisible();
    await card
      .getByRole("button", { name: labels.publish, exact: true })
      .click();
    await expect(
      card.getByText(labels.published, { exact: true }),
    ).toBeVisible();
    await expect(
      card.getByRole("button", { name: labels.publish, exact: true }),
    ).toHaveCount(0);
    await card
      .getByRole("button", { name: labels.unpublish, exact: true })
      .click();
    await expect(card.getByText(labels.draft, { exact: true })).toBeVisible();
    await card
      .getByRole("button", { name: labels.remove, exact: true })
      .click();
    await expect(card).toHaveCount(0);
    const archived = page.getByRole("region", {
      name: locale === "en" ? "Archived sources" : "Архивные источники",
    });
    await expect(archived.getByText(title, { exact: true })).toBeVisible();
    const row = archived.locator("article").filter({ hasText: title });
    await row
      .getByLabel(
        locale === "en" ? "Confirm your password" : "Подтвердите пароль",
      )
      .fill(f.password);
    await row
      .getByLabel(
        locale === "en"
          ? "I understand this is permanent"
          : "Я понимаю, что это необратимо",
      )
      .check();
    await row
      .getByRole("button", {
        name: locale === "en" ? "Delete permanently" : "Удалить навсегда",
        exact: true,
      })
      .click();
    await expect(row).toHaveCount(0);
  });
