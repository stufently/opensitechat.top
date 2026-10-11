import { test, expect } from "@playwright/test";
test("Owner wizard uses the one-use expiring token and explains unavailable email; expired token cannot submit", async ({
  browser,
  request,
}, testInfo) => {
  const reset = await request.post("http://localhost:6433/setup-test/reset");
  expect(reset.status()).toBe(200);
  const token = (await reset.json()).setup_token;
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto("/");
    await expect(
      page.getByRole("heading", { name: "Set up OpenSiteChat" }),
    ).toBeVisible();
    await expect(page.getByRole("status")).toContainText(
      "one-use setup token expires",
    );
    await expect(page.getByRole("status")).toContainText(
      "Email delivery is unavailable",
    );
    await page.getByLabel("Your name", { exact: true }).fill("Browser Owner");
    await page
      .getByLabel("Workspace name", { exact: true })
      .fill("Setup " + testInfo.project.name);
    await page.getByLabel("Setup token", { exact: true }).fill(token);
    const email = `setup-browser-${testInfo.project.name}-${Date.now()}@example.test`;
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page
      .getByLabel("Password", { exact: true })
      .fill("Strong-browser-setup-password!42");
    await page
      .getByRole("button", { name: "Create workspace", exact: true })
      .click();
    await expect(
      page.getByRole("link", { name: "Inbox", exact: true }),
    ).toBeVisible();
    expect((await request.get("/health/ready")).status()).toBe(200);
    expect(
      (
        await request.post("/api/v1/setup", {
          headers: { "x-setup-token": token },
          data: {
            email: `other-${email}`,
            name: "Other",
            password: "Strong-other-setup-password!42",
            workspace_name: "Other",
          },
        })
      ).status(),
    ).toBe(409);
    await request.post("http://localhost:6433/setup-test/expire");
    await page.reload();
    await expect(page.getByRole("status")).toContainText(
      "setup token has expired",
    );
    await expect(
      page.getByRole("button", { name: "Create workspace", exact: true }),
    ).toBeDisabled();
    expect((await request.get("/health/ready")).status()).toBe(503);
  } finally {
    await request.post("http://localhost:6433/setup-test/restore");
    await context.close();
  }
});
