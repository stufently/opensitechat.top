import { createHmac, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
function code(uri: string) {
  const secret = new URL(uri).searchParams.get("secret")!;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secret.toUpperCase().replace(/=+$/, "")]
    .map((x) => alphabet.indexOf(x).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(
    Array.from({ length: Math.floor(bits.length / 8) }, (_, i) =>
      Number.parseInt(bits.slice(i * 8, i * 8 + 8), 2),
    ),
  );
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const digest = createHmac("sha1", key).update(counter).digest();
  const offset = digest[digest.length - 1]! & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(
    6,
    "0",
  );
}

for (const locale of ["en", "ru"] as const)
  test(`free cloud signup and domain proof (${locale})`, async ({
    page,
    request,
  }) => {
    test.setTimeout(60_000);
    const base = "http://localhost:6442",
      email = `browser-cloud-${randomUUID()}@example.test`,
      password = "Strong-fixture-password!42";
    const t =
      locale === "en"
        ? {
            signup: "Create account",
            name: "Your name",
            password: "Password",
            back: "Back",
            signin: "Sign in",
            workspace: "Workspace name",
            create: "Create workspace",
            enable: "Set up two-factor authentication",
            securityPassword: "Current password",
            uri: "Authenticator setup URI",
            code: "Authenticator code",
            verify: "Verify",
            sites: "Sites",
            siteName: "Site name",
            origin: "Website origin",
            newsite: "Add site",
            issuePassword: "Password to issue the domain proof",
            issue: "Issue domain proof",
            token: "Proof token",
            verifyPassword: "Password to verify the domain",
            verifyDomain: "Verify domain",
            verified: "This website origin is verified.",
            revokePassword: "Password to revoke the domain",
            revoke: "Revoke domain",
            waiting: "This website is waiting for domain verification.",
          }
        : {
            signup: "Создать аккаунт",
            name: "Ваше имя",
            password: "Пароль",
            back: "Назад",
            signin: "Войти",
            workspace: "Название команды",
            create: "Создать команду",
            enable: "Настроить двухфакторную защиту",
            securityPassword: "Текущий пароль",
            uri: "URI для настройки приложения",
            code: "Код из приложения",
            verify: "Проверить",
            sites: "Сайты",
            siteName: "Название сайта",
            origin: "Адрес сайта",
            newsite: "Добавить сайт",
            issuePassword: "Пароль для выпуска доказательства домена",
            issue: "Выпустить доказательство домена",
            token: "Токен подтверждения",
            verifyPassword: "Пароль для проверки домена",
            verifyDomain: "Проверить домен",
            verified: "Этот origin сайта подтверждён.",
            revokePassword: "Пароль для отзыва домена",
            revoke: "Отозвать домен",
            waiting: "Сайт ожидает подтверждения домена.",
          };
    await page.goto(base);
    if (locale === "ru")
      await page.getByRole("combobox", { name: "Language" }).selectOption("ru");
    await page.getByRole("button", { name: t.signup, exact: true }).click();
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel(t.name, { exact: true }).fill("Cloud owner");
    await page.getByLabel(t.password, { exact: true }).fill(password);
    await page.getByRole("button", { name: t.signup, exact: true }).click();
    let verification: string | null = null;
    await expect
      .poll(async () => {
        verification = (
          await (
            await request.get(base + "/test/mail", { params: { email } })
          ).json()
        ).url;
        return !!verification;
      })
      .toBe(true);
    await page.goto(verification!);
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel(t.password, { exact: true }).fill(password);
    await page.getByRole("button", { name: t.signin, exact: true }).click();
    await page.getByLabel(t.workspace, { exact: true }).fill("Browser cloud");
    await page.getByRole("button", { name: t.create, exact: true }).click();
    await page.getByLabel(t.securityPassword, { exact: true }).fill(password);
    await page.getByRole("button", { name: t.enable, exact: true }).click();
    const uri = await page.getByLabel(t.uri, { exact: true }).inputValue();
    await page.getByLabel(t.code, { exact: true }).fill(code(uri));
    await page.getByRole("button", { name: t.verify, exact: true }).click();
    await page
      .getByRole("navigation")
      .getByRole("link", { name: t.sites, exact: true })
      .click();
    await page.getByLabel(t.siteName, { exact: true }).fill("Domain proof");
    await page
      .getByLabel(t.origin, { exact: true })
      .fill("https://browser-domain.example.test");
    await page.getByRole("button", { name: t.newsite, exact: true }).click();
    await page.getByLabel(t.issuePassword, { exact: true }).fill(password);
    await page.getByRole("button", { name: t.issue, exact: true }).click();
    const token = await page.getByLabel(t.token, { exact: true }).inputValue();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(
      (
        await request.post(base + "/test/domain-proof", { data: { token } })
      ).ok(),
    ).toBe(true);
    await page.getByLabel(t.verifyPassword, { exact: true }).fill(password);
    await page
      .getByRole("button", { name: t.verifyDomain, exact: true })
      .click();
    await expect(page.getByText(t.verified, { exact: true })).toBeVisible();
    await expect(
      page.locator("code").filter({ hasText: "/widget/loader.js" }).first(),
    ).toBeVisible();
    await page.getByLabel(t.revokePassword, { exact: true }).fill(password);
    await page.getByRole("button", { name: t.revoke, exact: true }).click();
    await expect(page.getByText(t.waiting, { exact: true })).toBeVisible();
    expect(
      await page.evaluate(() => JSON.stringify({ ...localStorage })),
    ).not.toContain(password);
    expect(page.url()).not.toContain(token);
  });
