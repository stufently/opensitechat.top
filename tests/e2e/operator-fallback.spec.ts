import { expect, test } from "@playwright/test";

test("operator receives new messages promptly while its WebSocket is unavailable", async ({
  browser,
  request,
}) => {
  const fixture = await (
    await request.get("http://localhost:6433/fixture")
  ).json();
  const visitors = await browser.newContext(),
    operators = await browser.newContext();
  const visitor = await visitors.newPage(),
    operator = await operators.newPage();
  try {
    await operators.routeWebSocket("**/api/v1/realtime", (socket) =>
      socket.close({ code: 1013, reason: "Controlled unavailable transport" }),
    );
    await visitor.goto("http://localhost:6433");
    const frame = visitor.frameLocator('iframe[title="OpenSiteChat support"]');
    await frame.getByRole("button", { name: "Chat with us" }).click();
    await frame
      .getByRole("textbox", { name: "Write a message…" })
      .fill("Operator fallback seed");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      frame.getByText("Operator fallback seed", { exact: true }),
    ).toBeVisible();
    await operator.goto("/");
    await operator
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(fixture.email);
    await operator
      .getByLabel("Password", { exact: true })
      .fill(fixture.password);
    await operator
      .getByRole("button", { name: "Sign in", exact: true })
      .click();
    await expect(
      operator.getByRole("heading", { name: /^Inbox/ }),
    ).toBeVisible();
    const initial = operator.waitForResponse(
      (response) => response.url().includes("/events?cursor=") && response.ok(),
    );
    await operator.locator(".conversation-item").first().click();
    await initial;
    await expect(
      operator
        .locator(".messages")
        .getByText("Operator fallback seed", { exact: true }),
    ).toBeVisible();
    await frame
      .getByRole("textbox", { name: "Write a message…" })
      .fill("Fresh message through operator HTTP fallback");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      operator
        .locator(".messages")
        .getByText("Fresh message through operator HTTP fallback", {
          exact: true,
        }),
    ).toBeVisible({ timeout: 1200 });
  } finally {
    await visitors.close();
    await operators.close();
  }
});
