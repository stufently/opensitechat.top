import { test, expect } from "@playwright/test";
for (const locale of ["en", "ru"] as const)
  test(`integration tokens and webhook DLQ are usable (${locale})`, async ({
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
    if (locale === "ru")
      await page.getByRole("combobox", { name: "Language" }).selectOption("ru");
    const t =
      locale === "en"
        ? {
            nav: "Integrations",
            name: "Token name",
            create: "Create",
            hide: "Hide secret",
            revoke: "Revoke",
            once: "This secret is shown once. Save it before closing.",
            url: "Receiver HTTPS URL",
            rotate: "Rotate secret",
            overlap: "Previous secret valid until",
            retry: "Retry delivery",
            remove: "Delete",
          }
        : {
            nav: "Интеграции",
            name: "Название токена",
            create: "Создать",
            hide: "Скрыть секрет",
            revoke: "Отозвать",
            once: "Секрет показан один раз. Сохраните его перед закрытием.",
            url: "HTTPS-адрес получателя",
            rotate: "Сменить секрет",
            overlap: "Старый секрет действителен до",
            retry: "Повторить доставку",
            remove: "Удалить",
          };
    await page.getByRole("link", { name: t.nav, exact: true }).click();
    const tokenName = `Browser token ${locale} ${info.project.name} ${info.repeatEachIndex}`;
    await page.getByLabel(t.name, { exact: true }).fill(tokenName);
    await page.getByLabel("contacts:read", { exact: true }).check();
    await page
      .getByRole("button", { name: t.create, exact: true })
      .first()
      .click();
    const secret = page.getByRole("textbox", { name: t.once, exact: true });
    await expect(secret).toHaveValue(/^osc_api_/);
    await page.getByRole("button", { name: t.hide, exact: true }).click();
    await expect(secret).toHaveCount(0);
    const row = page.getByRole("listitem").filter({ hasText: tokenName });
    await row.getByRole("button", { name: t.revoke, exact: true }).click();
    await expect(
      row.getByRole("button", { name: t.revoke, exact: true }),
    ).toBeDisabled();
    const url = `https://receiver.example.test/${locale}/${info.project.name}/${info.repeatEachIndex}`;
    await page.getByLabel(t.url, { exact: true }).fill(url);
    await page.getByLabel("conversation.created", { exact: true }).check();
    const endpointResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname ===
          `/api/v1/workspaces/${f.workspace}/webhooks` &&
        response.status() === 201,
    );
    await page
      .getByRole("button", { name: t.create, exact: true })
      .last()
      .click();
    const endpoint = await (await endpointResponse).json();
    await expect(secret).toHaveValue(/^osc_wh_/);
    await page.getByRole("button", { name: t.hide, exact: true }).click();
    const webhook = page.getByRole("listitem").filter({ hasText: url });
    await webhook.getByRole("button", { name: t.rotate, exact: true }).click();
    await expect(webhook.getByText(new RegExp(t.overlap))).toBeVisible();
    await page.getByRole("button", { name: t.hide, exact: true }).click();
    const fixtureResponse = await request.post(
      `http://localhost:6433/integration-test/dead?endpoint_id=${endpoint.id}`,
    );
    expect(fixtureResponse.ok(), await fixtureResponse.text()).toBe(true);
    const fixture = await fixtureResponse.json();
    await page.reload();
    const dead = page.locator(`tr[data-delivery-id="${fixture.delivery_id}"]`);
    await expect(dead).toContainText("dead");
    const retryResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname ===
          `/api/v1/workspaces/${f.workspace}/webhook-deliveries/${fixture.delivery_id}/retry`,
    );
    await dead.getByRole("button", { name: t.retry, exact: true }).click();
    expect((await retryResponse).status()).toBe(200);
    await expect(
      dead.getByRole("button", { name: t.retry, exact: true }),
    ).toHaveCount(0);
    await page
      .getByRole("link", {
        name: locale === "en" ? "Inbox" : "Входящие",
        exact: true,
      })
      .click();
    await page.getByRole("link", { name: t.nav, exact: true }).click();
    await expect(secret).toHaveCount(0);
    // The fixture starts no continuous webhook worker. Retire this scenario's
    // receiver through the real UI so later history tests cannot fill its queue.
    const removeResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        new URL(response.url()).pathname ===
          `/api/v1/workspaces/${f.workspace}/webhooks/${endpoint.id}`,
    );
    await webhook.getByRole("button", { name: t.remove, exact: true }).click();
    expect((await removeResponse).status()).toBe(200);
    await expect(webhook).toHaveCount(0);
  });
