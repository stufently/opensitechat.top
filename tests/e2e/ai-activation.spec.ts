import { test, expect } from "@playwright/test";

for (const locale of ["en", "ru"] as const)
  test(`autopilot requires twenty manual reviews and explicit approval (${locale})`, async ({
    page,
    request,
    browser,
  }, info) => {
    test.setTimeout(60000);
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
    const workspaceURL = `/api/v1/workspaces/${fixture.workspace}`;
    const siteResponse = await page.request.post(`${workspaceURL}/sites`, {
      headers: { origin: "http://localhost:6432" },
      data: {
        name: `Activation ${locale} ${info.project.name}`,
        origin: "http://localhost:6433",
        default_locale: locale,
      },
    });
    expect(siteResponse.status()).toBe(201);
    const site = await siteResponse.json();
    const siteURL = `${workspaceURL}/sites/${site.id}`;
    expect(
      (
        await page.request.post(`${siteURL}/knowledge`, {
          headers: { origin: "http://localhost:6432" },
          data: {
            title: "Support hours",
            body: "Support hours are Monday–Friday, 09:00–17:00 UTC.",
            published: true,
          },
        })
      ).status(),
    ).toBe(201);
    expect(
      (
        await page.request.put(`${siteURL}/ai`, {
          headers: { origin: "http://localhost:6432" },
          data: { enabled: true, provider: "codex", call_limit: 1000 },
        })
      ).status(),
    ).toBe(200);
    if (locale === "ru")
      await page.getByRole("combobox", { name: "Language" }).selectOption("ru");
    const labels =
      locale === "en"
        ? {
            nav: "Knowledge",
            heading: "Autopilot",
            questions: "Twenty test questions",
            run: "Run site tests",
            review: "Review result",
            grounded: "Grounded answer",
            save: "Save review",
            approve: "Approve site tests",
            acknowledge:
              "I reviewed all twenty answers and approve this model and these published sources.",
            enable: "Enable autopilot",
            disable: "Disable autopilot",
          }
        : {
            nav: "База знаний",
            heading: "Автопилот",
            questions: "Двадцать тестовых вопросов",
            run: "Проверить ответы сайта",
            review: "Оценка ответа",
            grounded: "Ответ подтверждён источниками",
            save: "Сохранить оценку",
            approve: "Одобрить проверку сайта",
            acknowledge:
              "Я проверил все двадцать ответов и одобряю эту модель и опубликованные источники.",
            enable: "Включить автопилот",
            disable: "Выключить автопилот",
          };
    await page.getByRole("link", { name: labels.nav, exact: true }).click();
    await page
      .getByRole("combobox", {
        name: locale === "en" ? "Site name" : "Название сайта",
        exact: true,
      })
      .selectOption(site.id);
    const activation = page.getByRole("region", {
      name: labels.heading,
      exact: true,
    });
    await expect(
      activation.getByRole("button", { name: labels.enable, exact: true }),
    ).toBeDisabled();
    await activation
      .getByRole("textbox", { name: labels.questions })
      .fill(
        Array.from(
          { length: 20 },
          (_, i) =>
            `Support hours ${locale} ${info.project.name} test question ${i}`,
        ).join("\n"),
      );
    await activation
      .getByRole("button", { name: labels.run, exact: true })
      .click();
    await expect(activation.locator("article.activation-case")).toHaveCount(20);
    await expect(
      activation.getByRole("button", { name: labels.approve, exact: true }),
    ).toBeDisabled();
    for (let i = 0; i < 20; i++) {
      const item = activation.locator("article.activation-case").nth(i);
      await expect(
        item.getByText("Support is available Monday–Friday, 09:00–17:00 UTC.", {
          exact: true,
        }),
      ).toBeVisible({ timeout: 30000 });
      await item
        .getByRole("combobox", { name: labels.review, exact: true })
        .selectOption("grounded");
      await item
        .getByRole("button", { name: labels.save, exact: true })
        .click();
      await expect(
        item.getByRole("combobox", { name: labels.review, exact: true }),
      ).toHaveValue("grounded");
    }
    await expect(
      activation.getByRole("button", { name: labels.approve, exact: true }),
    ).toBeDisabled();
    await activation
      .getByRole("checkbox", { name: labels.acknowledge, exact: true })
      .check();
    await activation
      .getByRole("button", { name: labels.approve, exact: true })
      .click();
    await expect(
      activation.getByRole("button", { name: labels.enable, exact: true }),
    ).toBeEnabled();
    await activation
      .getByRole("button", { name: labels.enable, exact: true })
      .click();
    await expect(
      activation.getByRole("button", { name: labels.disable, exact: true }),
    ).toBeVisible();
    const visitorContext = await browser.newContext();
    try {
      const visitor = await visitorContext.newPage();
      await visitor.goto(`http://localhost:6433/site/${site.public_key}`);
      const widget = visitor.frameLocator(
        'iframe[title="OpenSiteChat support"]',
      );
      await widget
        .getByRole("button", {
          name: locale === "en" ? "Chat with us" : "Написать нам",
        })
        .click();
      await widget
        .getByRole("textbox", {
          name: locale === "en" ? "Write a message…" : "Напишите сообщение…",
        })
        .fill(`Support hours visitor ${locale} ${info.project.name}`);
      await widget
        .getByRole("button", {
          name: locale === "en" ? "Send" : "Отправить",
          exact: true,
        })
        .click();
      await expect(
        widget.getByText(
          "Support is available Monday–Friday, 09:00–17:00 UTC.",
          { exact: true },
        ),
      ).toBeVisible({ timeout: 20000 });
      await expect(
        widget.getByText(
          locale === "en" ? "AI assistant is replying" : "Отвечает ИИ-помощник",
          { exact: true },
        ),
      ).toBeVisible();
      await widget
        .getByRole("button", {
          name: locale === "en" ? "Talk to a person" : "Позвать оператора",
          exact: true,
        })
        .click();
      await expect(
        widget.getByText(
          locale === "en" ? "Waiting for a team member" : "Ожидаем оператора",
          { exact: true },
        ),
      ).toBeVisible();
    } finally {
      await visitorContext.close();
    }
    await activation
      .getByRole("button", { name: labels.disable, exact: true })
      .click();
    await expect(
      activation.getByRole("button", { name: labels.enable, exact: true }),
    ).toBeVisible();
  });
