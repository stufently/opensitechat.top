import { test, expect } from "@playwright/test";
for (const locale of ["en", "ru"] as const)
  test(`owner transfer and unavailable Telegram (${locale})`, async ({
    page,
    request,
  }) => {
    const f = await (
      await request.post("http://localhost:6433/governance-test/fixture")
    ).json();
    const t =
      locale === "en"
        ? {
            nav: "Workspace ownership",
            target: "New owner",
            password: "Confirm your password",
            create: "Create transfer",
            once: "Save this transfer token and share it privately with the selected member. It expires in 24 hours.",
            hide: "Hide secret",
            signin: "Sign in",
            authpw: "Password",
            signout: "Sign out",
            notifications: "Notifications",
            unavailable: "Telegram is not configured",
            token: "Transfer token",
            accept: "Accept ownership",
            inbox: "Inbox",
          }
        : {
            nav: "Владелец пространства",
            target: "Новый владелец",
            password: "Подтвердите пароль",
            create: "Создать передачу",
            once: "Сохраните токен и передайте его лично выбранному сотруднику. Он действует 24 часа.",
            hide: "Скрыть секрет",
            signin: "Войти",
            authpw: "Пароль",
            signout: "Выйти",
            notifications: "Уведомления",
            unavailable: "Telegram не настроен",
            token: "Токен передачи",
            accept: "Принять владение",
            inbox: "Входящие",
          };
    await page.goto("/");
    if (locale === "ru")
      await page.getByRole("combobox", { name: "Language" }).selectOption("ru");
    await page
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(f.owner.email);
    await page.getByLabel(t.authpw, { exact: true }).fill(f.owner.password);
    await page.getByRole("button", { name: t.signin, exact: true }).click();
    await expect(
      page.getByRole("heading", { name: t.inbox, level: 1 }),
    ).toBeVisible();
    await page
      .getByRole("link", { name: t.notifications, exact: true })
      .click();
    await expect(page.getByText(t.unavailable, { exact: true })).toBeVisible();
    await page.getByRole("link", { name: t.nav, exact: true }).click();
    await page
      .getByLabel(t.target, { exact: true })
      .selectOption(f.target.membership_id);
    const issuer = page
      .getByRole("button", { name: t.create, exact: true })
      .locator("..");
    await issuer.getByLabel(t.password, { exact: true }).fill(f.owner.password);
    await issuer.getByRole("button", { name: t.create, exact: true }).click();
    const secret = page.getByRole("textbox", { name: t.once, exact: true });
    await expect(secret).toHaveValue(/^osc_owner_/);
    const token = await secret.inputValue();
    expect(
      await page.evaluate(
        (value) =>
          JSON.stringify({
            local: { ...localStorage },
            session: { ...sessionStorage },
          }).includes(value),
        token,
      ),
    ).toBe(false);
    await page.getByRole("button", { name: t.hide, exact: true }).click();
    await expect(secret).toHaveCount(0);
    await page.getByRole("button", { name: t.signout, exact: true }).click();
    await page
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(f.target.email);
    await page.getByLabel(t.authpw, { exact: true }).fill(f.target.password);
    await page.getByRole("button", { name: t.signin, exact: true }).click();
    await expect(
      page.getByRole("heading", { name: t.inbox, level: 1 }),
    ).toBeVisible();
    await page.getByRole("link", { name: t.nav, exact: true }).click();
    await expect(
      page.getByRole("button", { name: t.create, exact: true }),
    ).toHaveCount(0);
    const accept = page
      .getByRole("button", { name: t.accept, exact: true })
      .locator("..");
    await accept.getByLabel(t.token, { exact: true }).fill(token);
    await accept
      .getByLabel(t.password, { exact: true })
      .fill(f.target.password);
    await accept.getByRole("button", { name: t.accept, exact: true }).click();
    await expect(
      page.getByRole("button", { name: t.create, exact: true }),
    ).toBeVisible();
    await expect(page.locator(".identity small")).toHaveText("owner");
    await expect(secret).toHaveCount(0);
  });
