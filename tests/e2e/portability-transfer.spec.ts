import { createHmac } from "node:crypto";
import { expect, test, type Page, type TestInfo } from "@playwright/test";

test.setTimeout(90_000);

const API = "http://localhost:6433";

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

const en = {
  language: "Language",
  locale: "en",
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
  workspace: "Workspace",
  target: "Target workspace identifier",
  prepare: "Prepare transfer",
  createTransferArchive: "Create transfer archive",
  completed: "Completed",
  download: "Download",
  issue: "Issue read credential",
  credential: "Migration read credential",
  hide: "Hide",
  sourceUrl: "Source HTTPS URL",
  passwordCredential: "Password credential",
  saveEnrollment: "Save source trust",
  enrollmentSaved:
    "Source trust is saved. The read credential is no longer shown.",
  file: "Archive file",
  upload: "Upload and check",
  valid: "Dry run is valid",
  importArchive: "Import",
  receipt: "Import receipt",
  refresh: "Refresh source deletions",
  confirmation: "Target import confirmation",
  observed: "Owner observed successful target import",
  finalize: "Finalize transfer",
  finalized: "Finalized",
  cancelExplain:
    "Cancel only before the target workspace is activated. This avoids a second active copy.",
  cancelTransfer: "Cancel transfer",
  canceled: "Canceled",
};

const ru: typeof en = {
  ...en,
  language: "Язык",
  locale: "ru",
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
  workspace: "Пространство",
  target: "Идентификатор целевого пространства",
  prepare: "Подготовить перенос",
  createTransferArchive: "Создать архив переноса",
  completed: "Завершено",
  download: "Скачать",
  issue: "Выдать ключ чтения",
  credential: "Ключ чтения переноса",
  hide: "Скрыть",
  sourceUrl: "HTTPS-адрес источника",
  passwordCredential: "Пароль источника",
  saveEnrollment: "Сохранить доверие к источнику",
  enrollmentSaved:
    "Доверие к источнику сохранено. Ключ чтения больше не отображается.",
  file: "Файл архива",
  upload: "Загрузить и проверить",
  valid: "Пробный разбор успешен",
  importArchive: "Импортировать",
  receipt: "Квитанция импорта",
  refresh: "Обновить удаления источника",
  confirmation: "Подтверждение импорта",
  observed: "Владелец видел успешный импорт в целевом пространстве",
  finalize: "Завершить перенос",
  finalized: "Зафиксировано",
  cancelExplain:
    "Отмена возможна только до активации целевого пространства. Так не появится вторая активная копия.",
  cancelTransfer: "Отменить перенос",
  canceled: "Отменено",
};

type Words = typeof en;

type FixtureBody = {
  email: string;
  password: string;
  sourceWorkspace: string;
  targetWorkspace: string;
  sourceUrl: string;
};

type Counts = {
  sourceLifecycle: string;
  targetLifecycle: string;
  sourceMessages: number;
  targetMessages: number;
  targetOwnerCount: number;
};

function trackErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

async function openFixture(page: Page) {
  const response = await page.request.post(`${API}/portability-test/fixture`);
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as FixtureBody;
}

async function countsFor(page: Page, source: string) {
  const response = await page.request.get(
    `${API}/portability-test/state?source=${source}`,
  );
  expect(response.ok()).toBeTruthy();
  const body = (await response.json()) as Counts;
  expect(Object.keys(body).sort()).toEqual([
    "sourceLifecycle",
    "sourceMessages",
    "targetLifecycle",
    "targetMessages",
    "targetOwnerCount",
  ]);
  return body;
}

async function persisted(page: Page) {
  return page.evaluate(() =>
    JSON.stringify({
      local: { ...localStorage },
      session: { ...sessionStorage },
    }),
  );
}

async function loginAndEnableTotp(page: Page, fixture: FixtureBody, t: Words) {
  await page.goto("/");
  await page
    .getByRole("combobox", { name: "Language", exact: true })
    .selectOption(t.locale);
  await page
    .getByRole("textbox", { name: "Email", exact: true })
    .fill(fixture.email);
  await page.getByLabel(t.password, { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: t.login, exact: true }).click();
  await expect(
    page.getByRole("heading", { name: new RegExp(`^${t.inbox}`), level: 1 }),
  ).toBeVisible();
  await page.getByRole("link", { name: t.nav, exact: true }).click();
  await page.getByLabel(t.current, { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: t.enable, exact: true }).click();
  const uri = await page.getByLabel(t.uri, { exact: true }).inputValue();
  await page.getByLabel(t.code, { exact: true }).fill(totp(uri));
  await page.getByRole("button", { name: t.verify, exact: true }).click();
  await expect(page.getByLabel(t.uri, { exact: true })).toHaveCount(0);
  const stored = await persisted(page);
  expect(stored.includes(uri)).toBe(false);
}

async function chooseWorkspace(page: Page, t: Words, id: string) {
  await page
    .getByRole("combobox", { name: t.workspace, exact: true })
    .selectOption(id);
}

async function jobId(response: { json: () => Promise<unknown> }) {
  const body = (await response.json()) as { id?: string };
  expect(body.id).toEqual(expect.any(String));
  return body.id as string;
}

async function waitJob(page: Page, id: string, state: string) {
  const article = page.getByTestId(`portability-job-${id}`);
  await expect(article.getByText(state, { exact: true }).first()).toBeVisible({
    timeout: 60_000,
  });
  return article;
}

async function prepareTransfer(page: Page, t: Words, target: string) {
  await page.getByLabel(t.target, { exact: true }).fill(target);
  await page.getByRole("button", { name: t.prepare, exact: true }).click();
  await expect(
    page.getByRole("button", { name: t.createTransferArchive, exact: true }),
  ).toBeVisible();
}

async function transferRoundTrip(
  page: Page,
  testInfo: TestInfo,
  t: Words,
  fixture: FixtureBody,
) {
  await page.goto(`/portability?workspace_id=${fixture.sourceWorkspace}`);
  await expect(
    page.getByRole("combobox", { name: t.workspace, exact: true }),
  ).toBeVisible();
  await prepareTransfer(page, t, fixture.targetWorkspace);
  const exportWait = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().includes("/portability/transfers/") &&
      response.url().endsWith("/export") &&
      response.ok(),
  );
  await page
    .getByRole("button", { name: t.createTransferArchive, exact: true })
    .click();
  const exportId = await jobId(await exportWait);
  const exported = await waitJob(page, exportId, t.completed);
  const downloadPromise = page.waitForEvent("download");
  await exported.getByRole("link", { name: t.download, exact: true }).click();
  const download = await downloadPromise;
  const archivePath = testInfo.outputPath("transfer.zip");
  await download.saveAs(archivePath);

  await expect(
    page.getByRole("button", { name: t.issue, exact: true }),
  ).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole("button", { name: t.issue, exact: true }).click();
  const secretField = page.getByLabel(t.credential, { exact: true });
  await expect(secretField).toBeVisible();
  const credential = await secretField.inputValue();
  expect(credential.length).toBeGreaterThan(0);
  expect((await persisted(page)).includes(credential)).toBe(false);
  await chooseWorkspace(page, t, fixture.targetWorkspace);
  await expect(page.getByLabel(t.sourceUrl, { exact: true })).toBeVisible();
  await expect(secretField).toHaveCount(0);
  await page.getByLabel(t.sourceUrl, { exact: true }).fill(fixture.sourceUrl);
  await page.getByLabel(t.passwordCredential, { exact: true }).fill(credential);
  await page
    .getByRole("button", { name: t.saveEnrollment, exact: true })
    .click();
  await expect(
    page.getByText(t.enrollmentSaved, { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByLabel(t.passwordCredential, { exact: true }),
  ).toHaveValue("");
  expect((await persisted(page)).includes(credential)).toBe(false);

  await page.getByLabel(t.file, { exact: true }).setInputFiles(archivePath);
  const validationWait = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().includes("/portability/validations") &&
      response.ok(),
  );
  await page.getByRole("button", { name: t.upload, exact: true }).click();
  const _validationId = await jobId(await validationWait);
  await expect(page.getByText(t.valid, { exact: true })).toBeVisible({
    timeout: 60_000,
  });
  const importWait = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().includes("/portability/imports") &&
      response.status() === 202,
  );
  await page
    .getByRole("button", { name: t.importArchive, exact: true })
    .click();
  const importId = await jobId(await importWait);
  await page.reload();
  await waitJob(page, importId, t.completed);
  const receipt = page.getByLabel(t.receipt, { exact: true });
  await expect(receipt).toHaveJSProperty("readOnly", true);
  const beforeRefresh = await receipt.inputValue();
  expect(beforeRefresh.length).toBeGreaterThan(0);

  const listed = await page.request.get(
    `/api/v1/workspaces/${fixture.targetWorkspace}/conversations`,
  );
  expect(listed.status()).toBe(200);
  const imported = await countsFor(page, fixture.sourceWorkspace);
  expect(imported.targetMessages).toBeGreaterThan(0);
  expect(imported.targetOwnerCount).toBe(1);
  expect(imported.sourceMessages).toBeGreaterThan(0);
  const sourceMessages = imported.sourceMessages;

  const targetInbox = page.waitForResponse(
    (response) =>
      response
        .url()
        .includes(
          `/api/v1/workspaces/${fixture.targetWorkspace}/conversations`,
        ) &&
      response.request().method() === "GET" &&
      response.ok(),
  );
  await page.getByRole("link", { name: t.inbox, exact: true }).click();
  await targetInbox;
  await expect(
    page.getByText("Portable browser message", { exact: true }).first(),
  ).toBeVisible();
  await page.goto(`/portability?workspace_id=${fixture.targetWorkspace}`);
  await expect(page.getByLabel(t.receipt, { exact: true })).toBeVisible();

  const replayWait = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().includes("/portability/replays") &&
      response.ok(),
  );
  await page.getByRole("button", { name: t.refresh, exact: true }).click();
  const replayId = await jobId(await replayWait);
  await waitJob(page, replayId, t.completed);
  const confirmation = await page
    .getByLabel(t.receipt, { exact: true })
    .inputValue();
  expect(confirmation.length).toBeGreaterThan(0);

  await chooseWorkspace(page, t, fixture.sourceWorkspace);
  await page.getByLabel(t.confirmation, { exact: true }).fill(confirmation);
  await page.getByRole("checkbox", { name: t.observed, exact: true }).check();
  await page.getByRole("button", { name: t.finalize, exact: true }).click();
  await expect(
    page.getByText(t.finalized, { exact: true }).first(),
  ).toBeVisible({
    timeout: 30_000,
  });
  const finished = await countsFor(page, fixture.sourceWorkspace);
  expect(finished.sourceLifecycle).toBe("transferred");
  expect(finished.targetLifecycle).toBe("active");
  expect(finished.sourceMessages).toBe(sourceMessages);
  expect(finished.sourceMessages).toBeGreaterThan(0);

  const sourceList = await page.request.get(
    `/api/v1/workspaces/${fixture.sourceWorkspace}/conversations`,
  );
  expect([403, 404]).toContain(sourceList.status());
  await expect(
    page.locator(`option[value="${fixture.sourceWorkspace}"]`),
  ).toHaveCount(1);
}

test("owner completes a workspace transfer in English", async ({
  page,
}, testInfo) => {
  const errors = trackErrors(page);
  const fixture = await openFixture(page);
  await loginAndEnableTotp(page, fixture, en);
  await transferRoundTrip(page, testInfo, en, fixture);
  expect(errors).toEqual([]);
});

test("owner completes a workspace transfer in Russian", async ({
  page,
}, testInfo) => {
  const errors = trackErrors(page);
  const fixture = await openFixture(page);
  await loginAndEnableTotp(page, fixture, ru);
  await transferRoundTrip(page, testInfo, ru, fixture);
  expect(errors).toEqual([]);
});

test("owner cancels a prepared transfer before the target is activated", async ({
  page,
}) => {
  const errors = trackErrors(page);
  const fixture = await openFixture(page);
  await loginAndEnableTotp(page, fixture, en);
  const before = await countsFor(page, fixture.sourceWorkspace);
  await page.goto(`/portability?workspace_id=${fixture.sourceWorkspace}`);
  await prepareTransfer(page, en, fixture.targetWorkspace);
  await page
    .getByRole("checkbox", { name: en.cancelExplain, exact: true })
    .check();
  await page
    .getByRole("button", { name: en.cancelTransfer, exact: true })
    .click();
  await expect(
    page.getByText(en.canceled, { exact: true }).first(),
  ).toBeVisible();
  const after = await countsFor(page, fixture.sourceWorkspace);
  expect(after.sourceLifecycle).toBe("active");
  expect(after.targetLifecycle).toBe("active");
  expect(after.sourceMessages).toBe(before.sourceMessages);
  expect(after.targetMessages).toBe(before.targetMessages);
  expect(after.targetOwnerCount).toBe(before.targetOwnerCount);
  await prepareTransfer(page, en, fixture.targetWorkspace);
  expect(errors).toEqual([]);
});

test("a late source credential never appears after switching workspaces", async ({
  page,
}) => {
  const fixture = await openFixture(page);
  await loginAndEnableTotp(page, fixture, en);
  await page.goto(`/portability?workspace_id=${fixture.sourceWorkspace}`);
  await prepareTransfer(page, en, fixture.targetWorkspace);
  const exported = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" && r.url().endsWith("/export") && r.ok(),
  );
  await page
    .getByRole("button", { name: en.createTransferArchive, exact: true })
    .click();
  await waitJob(page, await jobId(await exported), en.completed);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = () => {};
  const received = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let delivered = () => {};
  const delivery = new Promise<void>((resolve) => {
    delivered = resolve;
  });
  let routeStarted = false;
  await page.route("**/portability/transfers/*/credential", async (route) => {
    routeStarted = true;
    try {
      const response = await route.fetch();
      entered();
      await held;
      await route.fulfill({ response });
    } finally {
      delivered();
    }
  });
  try {
    await page.getByRole("button", { name: en.issue, exact: true }).click();
    await received;
    await chooseWorkspace(page, en, fixture.targetWorkspace);
    await expect(
      page.getByLabel(en.passwordCredential, { exact: true }),
    ).toBeVisible();
    release();
    await delivery;
    // Observe the delivered real response across browser rendering, not merely before it resolves.
    await page.waitForTimeout(250);
    await expect(page.getByLabel(en.credential, { exact: true })).toHaveCount(
      0,
    );
    await page
      .getByLabel(en.passwordCredential, { exact: true })
      .fill("owned-private-draft");
    await chooseWorkspace(page, en, fixture.sourceWorkspace);
    await chooseWorkspace(page, en, fixture.targetWorkspace);
    await expect(
      page.getByLabel(en.passwordCredential, { exact: true }),
    ).toHaveValue("");
  } finally {
    release();
    if (routeStarted) await delivery;
    await page.unroute("**/portability/transfers/*/credential");
  }
});
