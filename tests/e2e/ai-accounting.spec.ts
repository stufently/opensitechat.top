import { test, expect } from "@playwright/test";
test("Owner sees honest CLI accounting and explicitly resolves an unknown call", async ({
  browser,
  request,
}, testInfo) => {
  const f = await (await request.get("http://localhost:6433/fixture")).json();
  const question = `Fixture unknown accounting ${testInfo.project.name}`;
  const visitorContext = await browser.newContext(),
    operatorContext = await browser.newContext();
  const visitor = await visitorContext.newPage(),
    operator = await operatorContext.newPage();
  try {
    await visitor.goto("http://localhost:6433");
    const frame = visitor.frameLocator('iframe[title="OpenSiteChat support"]');
    await frame.getByRole("button", { name: "Chat with us" }).click();
    await frame
      .getByRole("textbox", { name: "Write a message…" })
      .fill(question);
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await expect(frame.getByText(question, { exact: true })).toBeVisible();
    await operator.goto("/");
    await operator
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(f.email);
    await operator.getByLabel("Password", { exact: true }).fill(f.password);
    await operator
      .getByRole("button", { name: "Sign in", exact: true })
      .click();
    await expect(
      operator.getByRole("heading", { name: /^Inbox/ }),
    ).toBeVisible();
    await operator
      .locator(".conversation-item")
      .filter({ hasText: question })
      .click();
    await operator.getByRole("button", { name: "Suggest with AI" }).click();
    await expect(
      operator
        .locator(".copilot")
        .getByText("The provider outcome is unknown.", { exact: false }),
    ).toBeVisible();
    await operator
      .getByRole("link", { name: "Knowledge", exact: true })
      .click();
    await expect(
      operator.getByText("CLI usage is counted in calls.", { exact: false }),
    ).toBeVisible();
    await expect(
      operator.getByText("Pending or unknown calls: 1 of 5 per workspace.", {
        exact: true,
      }),
    ).toBeVisible();
    await operator
      .getByRole("textbox", {
        name: "Reason for releasing the call reservation",
      })
      .fill("Verified synthetic test provider; accept duplicate call risk");
    await operator
      .getByRole("button", { name: "Release call reservation" })
      .click();
    await expect(
      operator.getByRole("textbox", {
        name: "Reason for releasing the call reservation",
      }),
    ).toBeVisible();
    await operator
      .getByRole("checkbox", {
        name: "I checked the provider and accept that a new request may cause another charge.",
      })
      .check();
    await operator
      .getByRole("button", { name: "Release call reservation" })
      .click();
    await expect(
      operator.getByText("Pending or unknown calls: 0 of 5 per workspace.", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      operator.getByRole("textbox", {
        name: "Reason for releasing the call reservation",
      }),
    ).toHaveCount(0);
  } finally {
    await visitorContext.close();
    await operatorContext.close();
  }
});
