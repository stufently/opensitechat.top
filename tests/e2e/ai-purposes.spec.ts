import { test, expect } from "@playwright/test";

test("copilot uses public selections and waits for an explicit human send", async ({
  browser,
  request,
}, info) => {
  const fixture = await (
    await request.get("http://localhost:6433/fixture")
  ).json();
  const visitorContext = await browser.newContext();
  const staffContext = await browser.newContext();
  try {
    const visitor = await visitorContext.newPage();
    const staff = await staffContext.newPage();
    const question = `Support hours purpose test ${info.project.name}`;
    await visitor.goto("http://localhost:6433");
    const widget = visitor.frameLocator('iframe[title="OpenSiteChat support"]');
    await widget.getByRole("button", { name: "Chat with us" }).click();
    await widget
      .getByRole("textbox", { name: "Write a message…" })
      .fill(question);
    await widget.getByRole("button", { name: "Send", exact: true }).click();
    await expect(widget.getByText(question, { exact: true })).toBeVisible();
    await staff.goto("/");
    await staff
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(fixture.email);
    await staff.getByLabel("Password", { exact: true }).fill(fixture.password);
    await staff.getByRole("button", { name: "Sign in", exact: true }).click();
    await staff
      .locator(".conversation-item")
      .filter({ hasText: question })
      .click();
    await staff
      .getByRole("button", { name: "Private note", exact: true })
      .click();
    await staff
      .getByRole("textbox", { name: "Write a reply…" })
      .fill(`PRIVATE_PURPOSE_BROWSER ${info.project.name}`);
    await staff.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      staff
        .locator(".messages")
        .getByText(`PRIVATE_PURPOSE_BROWSER ${info.project.name}`, {
          exact: true,
        }),
    ).toBeVisible();
    const copilot = staff.locator(".copilot");
    const selection = copilot.getByRole("combobox", { name: "Public message" });
    await selection.selectOption({ label: question });
    await expect(
      selection
        .locator("option")
        .filter({ hasText: "PRIVATE_PURPOSE_BROWSER" }),
    ).toHaveCount(0);
    await copilot
      .getByRole("button", { name: "Rephrase", exact: true })
      .click();
    await expect(
      copilot.getByText("Rephrased public text.", { exact: true }),
    ).toBeVisible();
    await expect(
      widget.getByText("Rephrased public text.", { exact: true }),
    ).toHaveCount(0);
    await copilot
      .getByRole("combobox", { name: "Translation language" })
      .selectOption("ru");
    await copilot
      .getByRole("button", { name: "Translate", exact: true })
      .click();
    await expect(
      copilot.getByText("Перевод публичного текста.", { exact: true }),
    ).toBeVisible();
    await expect(
      widget.getByText("Перевод публичного текста.", { exact: true }),
    ).toHaveCount(0);
    await copilot
      .getByRole("button", { name: "Summarize", exact: true })
      .click();
    await expect(
      copilot.getByText("Private conversation summary.", { exact: true }),
    ).toBeVisible();
    await expect(
      widget.getByText("Private conversation summary.", { exact: true }),
    ).toHaveCount(0);
    await copilot
      .getByRole("button", { name: "Insert into private note", exact: true })
      .click();
    await expect(staff.locator(".composer-tabs button.active")).toHaveText(
      "Private note",
    );
    await copilot
      .getByRole("button", { name: "Rephrase", exact: true })
      .click();
    await expect(
      copilot.getByText("Rephrased public text.", { exact: true }),
    ).toBeVisible();
    await copilot
      .getByRole("button", { name: "Insert into reply", exact: true })
      .click();
    await staff.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      widget.getByText("Rephrased public text.", { exact: true }),
    ).toBeVisible();
    await expect(widget.getByText("PRIVATE_PURPOSE_BROWSER")).toHaveCount(0);
  } finally {
    await Promise.allSettled([visitorContext.close(), staffContext.close()]);
  }
});
