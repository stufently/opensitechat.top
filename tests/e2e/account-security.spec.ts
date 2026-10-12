import { createHmac } from "node:crypto";
import { test, expect } from "@playwright/test";
function totp(uri: string) {
  const secret = new URL(uri).searchParams.get("secret")!;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secret.toUpperCase().replace(/=+$/, "")]
    .map((value) => alphabet.indexOf(value).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(
    Array.from({ length: Math.floor(bits.length / 8) }, (_, i) =>
      Number.parseInt(bits.slice(i * 8, i * 8 + 8), 2),
    ),
  );
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const digest = createHmac("sha1", key).update(counter).digest();
  return String(
    (digest.readUInt32BE(digest[digest.length - 1]! & 15) & 0x7fffffff) %
      1000000,
  ).padStart(6, "0");
}
for (const locale of ["en", "ru"] as const)
  for (const mode of ["selfhosted", "saas"] as const)
    test(`account setup and recovery keep secrets out of persistence (${mode}, ${locale})`, async ({
      page,
      request,
    }) => {
      const f = await (
        await request.post(`http://localhost:6433/security-test/${mode}`)
      ).json();
      const t =
        locale === "en"
          ? {
              language: "Language",
              password: "Password",
              login: "Sign in",
              inbox: "Inbox",
              nav: "Account security",
              current: "Current password",
              enable: "Set up two-factor authentication",
              uri: "Authenticator setup URI",
              codes: "Recovery codes — save them now",
              code: "Authenticator code",
              verify: "Verify",
              logout: "Sign out",
              backupSwitch: "Use a recovery code",
              backup: "Recovery code",
              disable: "Disable two-factor authentication",
            }
          : {
              language: "Язык",
              password: "Пароль",
              login: "Войти",
              inbox: "Входящие",
              nav: "Безопасность аккаунта",
              current: "Текущий пароль",
              enable: "Настроить двухфакторную защиту",
              uri: "URI для настройки приложения",
              codes: "Коды восстановления — сохраните их сейчас",
              code: "Код из приложения",
              verify: "Проверить",
              logout: "Выйти",
              backupSwitch: "Использовать код восстановления",
              backup: "Код восстановления",
              disable: "Отключить двухфакторную защиту",
            };
      await page.goto("/");
      if (locale === "ru")
        await page
          .getByRole("combobox", { name: "Language" })
          .selectOption("ru");
      async function login() {
        await page
          .getByRole("textbox", { name: "Email", exact: true })
          .fill(f.email);
        await page.getByLabel(t.password, { exact: true }).fill(f.password);
        await page.getByRole("button", { name: t.login, exact: true }).click();
      }
      await login();
      if (mode === "selfhosted") {
        await expect(
          page.getByRole("heading", {
            name: new RegExp("^" + t.inbox),
            level: 1,
          }),
        ).toBeVisible();
        await page.getByRole("link", { name: t.nav, exact: true }).click();
      } else {
        await expect(
          page.getByRole("heading", { name: t.nav, exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("link", { name: t.inbox, exact: true }),
        ).toHaveCount(0);
      }
      await page.getByLabel(t.current, { exact: true }).fill(f.password);
      await page.getByRole("button", { name: t.enable, exact: true }).click();
      await expect(page.getByLabel(t.uri, { exact: true })).toBeVisible();
      const uri = await page.getByLabel(t.uri, { exact: true }).inputValue();
      const backup = (
        await page
          .getByRole("region", { name: t.codes, exact: true })
          .locator("pre")
          .innerText()
      ).split("\n")[0]!;
      await page.getByLabel(t.code, { exact: true }).fill(totp(uri));
      await page.getByRole("button", { name: t.verify, exact: true }).click();
      await expect(page.getByLabel(t.uri, { exact: true })).toHaveCount(0);
      if (mode === "saas") {
        await expect(
          page.getByRole("heading", {
            name: new RegExp("^" + t.inbox),
            level: 1,
          }),
        ).toBeVisible();
        await page.getByRole("link", { name: t.nav, exact: true }).click();
        await expect(
          page.getByRole("button", { name: t.disable, exact: true }),
        ).toHaveCount(0);
      }
      const persisted = await page.evaluate(() =>
        JSON.stringify({
          local: { ...localStorage },
          session: { ...sessionStorage },
        }),
      );
      expect(persisted.includes(uri) || persisted.includes(backup)).toBe(false);
      await page
        .getByRole("heading", { name: t.nav, exact: true })
        .locator("..")
        .getByRole("button", { name: t.logout, exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: t.login, exact: true }),
      ).toBeVisible();
      await login();
      await page
        .getByRole("button", { name: t.backupSwitch, exact: true })
        .click();
      await page.getByLabel(t.backup, { exact: true }).fill(backup);
      await page.getByRole("button", { name: t.verify, exact: true }).click();
      await expect(
        page.getByRole("heading", {
          name: new RegExp("^" + t.inbox),
          level: 1,
        }),
      ).toBeVisible();
      await expect(
        page.getByRole("region", { name: t.codes, exact: true }),
      ).toHaveCount(0);
    });
