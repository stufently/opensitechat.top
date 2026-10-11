import { test, expect } from "@playwright/test";
import sharp from "sharp";

test("private image attachments and contact/template tools work without exposing a note to the visitor", async ({
  browser,
  request,
}) => {
  test.setTimeout(90000);
  const replyTitle = `Welcome ${test.info().project.name}`,
    shortcut = `welcome-${test.info().project.name}`;
  const f = await (await request.get("http://localhost:6433/fixture")).json();
  const visitorContext = await browser.newContext(),
    operatorContext = await browser.newContext();
  try {
    const visitor = await visitorContext.newPage(),
      operator = await operatorContext.newPage();
    await visitor.goto("http://localhost:6433");
    const frame = visitor.frameLocator('iframe[title="OpenSiteChat support"]');
    await frame.getByRole("button", { name: "Chat with us" }).click();
    const image = await sharp({
      create: { width: 32, height: 24, channels: 3, background: "#28694f" },
    })
      .png()
      .toBuffer();
    await frame
      .locator('input[type="file"]')
      .setInputFiles(
        { name: "test.png", mimeType: "image/png", buffer: image },
        { timeout: 3000 },
      );
    await expect(frame.getByText("Ready", { exact: true })).toBeVisible({
      timeout: 15000,
    });
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await expect(frame.locator(".message img")).toBeVisible();
    await operator.goto("/");
    await operator
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(f.email);
    await operator.getByLabel("Password", { exact: true }).fill(f.password);
    await operator
      .getByRole("button", { name: "Sign in", exact: true })
      .click();
    await operator.locator(".conversation-item").first().click();
    await expect(operator.locator(".bubble img")).toBeVisible();
    await operator
      .getByRole("button", { name: "Contact", exact: true })
      .click();
    await operator
      .getByLabel("Contact name", { exact: true })
      .fill("Image visitor");
    await operator
      .getByRole("button", { name: "Save contact", exact: true })
      .click();
    await expect(operator.locator(".conversation-header strong")).toHaveText(
      "Image visitor",
    );
    await operator.getByLabel("New tag", { exact: true }).fill("Important");
    await operator
      .getByRole("button", { name: "Create tag", exact: true })
      .click();
    await operator
      .getByRole("button", { name: "Important", exact: true })
      .click();
    await expect(
      operator.getByRole("button", { name: "Important", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await operator
      .getByRole("button", { name: "Edit tag Important", exact: true })
      .click();
    await operator.getByLabel("New tag", { exact: true }).fill("Priority");
    await operator
      .getByRole("button", { name: "Save tag", exact: true })
      .click();
    await expect(
      operator.getByRole("button", { name: "Priority", exact: true }),
    ).toBeVisible();
    await operator
      .getByRole("button", { name: "Delete tag Priority", exact: true })
      .click();
    await expect(
      operator.getByRole("button", { name: "Priority", exact: true }),
    ).toHaveCount(0);

    await operator
      .getByRole("button", { name: "Private note", exact: true })
      .click();
    await operator.locator('.composer input[type="file"]').setInputFiles({
      name: "private.png",
      mimeType: "image/png",
      buffer: image,
    });
    await expect(
      operator.locator(".composer").getByText("Ready", { exact: true }),
    ).toBeVisible({ timeout: 15000 });
    await operator
      .getByRole("textbox", { name: "Write a reply…" })
      .fill("PRIVATE IMAGE NOTE");
    await operator.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      operator.getByText("PRIVATE IMAGE NOTE", { exact: true }),
    ).toBeVisible();
    await expect(frame.getByText("PRIVATE IMAGE NOTE")).toHaveCount(0);
    await expect(frame.locator(".message img")).toHaveCount(1);
    await operator
      .getByRole("link", { name: "Saved replies", exact: true })
      .click();
    await operator.getByLabel("Reply title", { exact: true }).fill(replyTitle);
    await operator.getByLabel("Shortcut", { exact: true }).fill(shortcut);
    await operator
      .getByLabel("Reply text", { exact: true })
      .fill("Hello {{name}}");
    await operator
      .getByRole("button", { name: "Save reply", exact: true })
      .click();
    await expect(operator.getByText(replyTitle, { exact: true })).toBeVisible();
    await operator.getByRole("link", { name: "Inbox", exact: true }).click();
    await operator.locator(".conversation-item").first().click();
    await operator
      .getByLabel("Saved reply", { exact: true })
      .selectOption({ label: replyTitle });
    await operator
      .getByRole("button", { name: "Preview reply", exact: true })
      .click();
    await expect(
      operator
        .locator(".template-preview")
        .getByText("Hello Image visitor", { exact: true }),
    ).toBeVisible();
    await expect(
      frame.getByText("Hello Image visitor", { exact: true }),
    ).toHaveCount(0);
    await operator
      .getByRole("button", { name: "Insert into reply", exact: true })
      .click();
    await operator.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      frame.getByText("Hello Image visitor", { exact: true }),
    ).toBeVisible();
  } finally {
    await visitorContext.close().catch(() => {});
    await operatorContext.close().catch(() => {});
  }
});
