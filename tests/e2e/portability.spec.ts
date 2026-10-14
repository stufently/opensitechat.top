import { test, expect, type Page, type TestInfo } from "@playwright/test";

test.setTimeout(60_000);

async function openArchives(page: Page) {
  const response = await page.request.post(
    "http://localhost:6433/privacy-test/fixture",
  );
  expect(response.ok()).toBeTruthy();
  const fixture = (await response.json()) as {
    email: string;
    password: string;
    workspace: string;
  };
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  await page
    .getByRole("textbox", { name: "Email", exact: true })
    .fill(fixture.email);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page
    .getByRole("link", { name: "Archives and transfer", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Archives and transfer", exact: true }),
  ).toBeVisible();
  return { fixture, errors };
}

async function roundTrip(
  page: Page,
  testInfo: TestInfo,
  labels: {
    create: string;
    completed: string;
    download: string;
    file: string;
    upload: string;
    valid: string;
    importName: string;
  },
) {
  await page.getByRole("button", { name: labels.create, exact: true }).click();
  const completed = page
    .locator("article")
    .filter({ has: page.getByText(labels.completed, { exact: true }) })
    .first();
  await expect(completed).toBeVisible({ timeout: 45_000 });
  const link = completed.getByRole("link", {
    name: labels.download,
    exact: true,
  });
  await expect(link).toBeVisible();
  const downloadPromise = page.waitForEvent("download");
  await link.click();
  const download = await downloadPromise;
  const archivePath = testInfo.outputPath("archive.zip");
  await download.saveAs(archivePath);
  await page
    .getByLabel(labels.file, { exact: true })
    .setInputFiles(archivePath);
  await page.getByRole("button", { name: labels.upload, exact: true }).click();
  await expect(page.getByText(labels.valid, { exact: true })).toBeVisible({
    timeout: 45_000,
  });
  await expect(
    page.getByRole("button", { name: labels.importName, exact: true }),
  ).toHaveCount(0);
  await page.reload();
  await expect(
    page.getByText(labels.completed, { exact: true }).first(),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: labels.download, exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByText(labels.valid, { exact: true })).toBeVisible();
}

test("owner exports and checks an archive in English", async ({
  page,
}, testInfo) => {
  const { errors } = await openArchives(page);
  await page
    .getByRole("combobox", { name: "Language", exact: true })
    .selectOption("en");
  await expect(
    page.getByRole("heading", { name: "Archives and transfer", exact: true }),
  ).toBeVisible();
  await roundTrip(page, testInfo, {
    create: "Create archive",
    completed: "Completed",
    download: "Download",
    file: "Archive file",
    upload: "Upload and check",
    valid: "Dry run is valid",
    importName: "Import",
  });
  expect(errors).toEqual([]);
});

test("owner exports and checks an archive in Russian", async ({
  page,
}, testInfo) => {
  const { errors } = await openArchives(page);
  await page
    .getByRole("combobox", { name: "Language", exact: true })
    .selectOption("ru");
  await expect(
    page.getByRole("heading", { name: "Архивы и перенос", exact: true }),
  ).toBeVisible();
  await roundTrip(page, testInfo, {
    create: "Создать архив",
    completed: "Завершено",
    download: "Скачать",
    file: "Файл архива",
    upload: "Загрузить и проверить",
    valid: "Пробный разбор успешен",
    importName: "Импортировать",
  });
  expect(errors).toEqual([]);
});
