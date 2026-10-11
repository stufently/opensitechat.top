import { test, expect } from "@playwright/test";
test("identify rotates history; reset clears other tabs; email scanners do not consume continuation", async ({
  browser,
  request,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage(),
    other = await context.newPage();
  try {
    await page.goto("http://localhost:6433");
    const frame = page.frameLocator('iframe[title="OpenSiteChat support"]');
    await frame.getByRole("button", { name: "Chat with us" }).click();
    await frame
      .getByRole("textbox", { name: "Write a message…" })
      .fill("IDENTITY PRIVATE HISTORY");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      frame.getByText("IDENTITY PRIVATE HISTORY", { exact: true }),
    ).toBeVisible();
    await other.goto("http://localhost:6433");
    const otherFrame = other.frameLocator(
      'iframe[title="OpenSiteChat support"]',
    );
    await otherFrame.getByRole("button", { name: "Chat with us" }).click();
    await expect(
      otherFrame.getByText("IDENTITY PRIVATE HISTORY", { exact: true }),
    ).toBeVisible();
    const assertion = await (
      await request.get("http://localhost:6433/assertion")
    ).json();
    const result = await page.evaluate(
      (a) => (window as any).OpenSiteChat.identify(a),
      assertion,
    );
    expect(result.history_policy).toBe("attached");
    await page.reload();
    await frame.getByRole("button", { name: "Chat with us" }).click();
    await expect(
      frame.getByText("IDENTITY PRIVATE HISTORY", { exact: true }),
    ).toBeVisible();
    await expect(
      otherFrame.getByText("IDENTITY PRIVATE HISTORY", { exact: true }),
    ).toBeVisible();
    await frame.getByRole("button", { name: "Continue by email" }).click();
    await frame
      .getByRole("textbox", { name: "Name (optional)" })
      .fill("Browser Visitor");
    await frame
      .getByRole("textbox", { name: "Email", exact: true })
      .fill("browser@example.test");
    await frame.getByRole("button", { name: "Email me a link" }).click();
    await expect(
      frame.getByText("Check your inbox for a one-time link.", { exact: true }),
    ).toBeVisible();
    const links = await (
        await request.get("http://localhost:6433/mailbox")
      ).json(),
      link = links.at(-1).url;
    await request.get(link.split("#")[0]);
    const continuation = await context.newPage();
    await continuation.addInitScript(() => {
      Object.defineProperty(window, "localStorage", {
        get() {
          throw new DOMException("Blocked", "SecurityError");
        },
      });
      Object.defineProperty(window, "sessionStorage", {
        get() {
          throw new DOMException("Blocked", "SecurityError");
        },
      });
    });
    await continuation.goto(link);
    await expect(continuation).toHaveURL(/\/widget\/email$/);
    await continuation.getByRole("button", { name: "Continue chat" }).click();
    await expect(
      continuation
        .frameLocator('iframe[title="Conversation"]')
        .getByText("IDENTITY PRIVATE HISTORY", { exact: true }),
    ).toBeVisible();
    await page.evaluate(() => (window as any).OpenSiteChat.reset());
    await expect(
      frame.getByText("IDENTITY PRIVATE HISTORY", { exact: true }),
    ).toHaveCount(0);
    await expect(
      otherFrame.getByText("IDENTITY PRIVATE HISTORY", { exact: true }),
    ).toHaveCount(0);
  } finally {
    await context.close();
  }
});
