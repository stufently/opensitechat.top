import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

for (const locale of ["en", "ru"] as const) {
  test(`team invitations and usage (${locale})`, async ({
    page,
    request,
    browser,
  }) => {
    const f = await (
      await request.post("http://localhost:6433/governance-test/fixture")
    ).json();
    const t =
      locale === "en"
        ? {
            language: "Language",
            password: "Password",
            signin: "Sign in",
            team: "Team",
            usage: "Usage",
            invite: "Invite teammate",
            email: "Email",
            link: "Invitation link",
            unlimited: "Unlimited",
            register: "Create account",
            name: "Name",
            accept: "Accept invitation",
            inbox: "Inbox",
          }
        : {
            language: "Язык",
            password: "Пароль",
            signin: "Войти",
            team: "Команда",
            usage: "Использование",
            invite: "Пригласить сотрудника",
            email: "Email",
            link: "Ссылка приглашения",
            unlimited: "Без ограничений",
            register: "Создать аккаунт",
            name: "Имя",
            accept: "Принять приглашение",
            inbox: "Входящие",
          };
    await page.goto("/");
    if (locale === "ru")
      await page.getByRole("combobox", { name: "Language" }).selectOption("ru");
    await page
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(f.owner.email);
    await page.getByLabel(t.password, { exact: true }).fill(f.owner.password);
    await page.getByRole("button", { name: t.signin, exact: true }).click();
    await page.getByRole("link", { name: t.usage, exact: true }).click();
    await expect(
      page.getByRole("heading", { name: t.usage, exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(t.unlimited, { exact: true }).first(),
    ).toBeVisible();
    await page.getByRole("link", { name: t.team, exact: true }).click();
    const email = `browser-invite-${randomUUID()}@example.test`;
    await page.getByRole("textbox", { name: t.email, exact: true }).fill(email);
    await page.getByRole("button", { name: t.invite, exact: true }).click();
    const link = await page
      .getByRole("textbox", { name: t.link, exact: true })
      .inputValue();
    const token = new URLSearchParams(new URL(link).hash.slice(1)).get(
      "invite",
    )!;
    expect(token).toBeTruthy();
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
    const context = await browser.newContext();
    try {
      const invitee = await context.newPage();
      await invitee.goto(link);
      if (locale === "ru")
        await invitee
          .getByRole("combobox", { name: "Language" })
          .selectOption("ru");
      await expect(invitee).not.toHaveURL(/#.*invite=/);
      await invitee
        .getByRole("textbox", { name: t.name, exact: true })
        .fill("New teammate");
      await invitee
        .getByRole("textbox", { name: t.email, exact: true })
        .fill(email);
      await invitee
        .getByLabel(t.password, { exact: true })
        .fill("Strong-browser-password!42");
      await invitee
        .getByRole("button", { name: t.register, exact: true })
        .click();
      await invitee
        .getByRole("button", { name: t.accept, exact: true })
        .click();
      await expect(
        invitee.getByRole("heading", { name: t.inbox, level: 1 }),
      ).toBeVisible();
      expect(
        await invitee.evaluate(
          (value) =>
            JSON.stringify({
              local: { ...localStorage },
              session: { ...sessionStorage },
            }).includes(value),
          token,
        ),
      ).toBe(false);
    } finally {
      await context.close();
    }
  });
}
