import { test, expect } from "@playwright/test";
test("visitor and operator exchange a real message; private notes stay private and pending messages survive reload", async ({
  browser,
  request,
}) => {
  const f = await (await request.get("http://localhost:6433/fixture")).json();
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
      .fill("What are your support hours?");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      frame.getByText("What are your support hours?", { exact: true }),
    ).toBeVisible();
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
    await operator.locator(".conversation-item").first().click();
    await operator
      .getByRole("button", { name: "Private note", exact: true })
      .click();
    await operator
      .getByRole("textbox", { name: "Write a reply…" })
      .fill("SECRET BROWSER NOTE");
    await operator.reload();
    await operator.locator(".conversation-item").first().click();
    await expect(operator.locator(".composer-tabs button.active")).toHaveText(
      "Private note",
    );
    await operator.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      operator.getByText("SECRET BROWSER NOTE", { exact: true }),
    ).toBeVisible();
    await operator.getByRole("button", { name: "Reply", exact: true }).click();
    await operator
      .getByRole("textbox", { name: "Write a reply…" })
      .fill("Hello visitor");
    await operator.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      frame.getByText("Hello visitor", { exact: true }),
    ).toBeVisible();
    await expect(frame.getByText("SECRET BROWSER NOTE")).toHaveCount(0);
    // Commit succeeds on the server, but its ACK is lost. Reload and retry must preserve the UUID.
    let lostAck = false;
    await operatorContext.route(
      "**/conversations/*/messages",
      async (route) => {
        if (!lostAck) {
          lostAck = true;
          await route.fetch();
          await route.abort("failed");
        } else await route.continue();
      },
    );
    await operator
      .getByRole("textbox", { name: "Write a reply…" })
      .fill("Operator lost ACK");
    await operator.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      operator.getByRole("button", { name: "Try again", exact: true }),
    ).toBeVisible();
    await operator.reload();
    await operator.locator(".conversation-item").first().click();
    await operator
      .getByRole("button", { name: "Try again", exact: true })
      .click();
    await expect(
      operator.getByRole("textbox", { name: "Write a reply…" }),
    ).toHaveValue("");
    await expect(
      operator
        .locator(".messages")
        .getByText("Operator lost ACK", { exact: true }),
    ).toHaveCount(1);
    await expect(
      frame.getByText("Operator lost ACK", { exact: true }),
    ).toHaveCount(1);
    await operatorContext.unroute("**/conversations/*/messages");
    await operator.getByRole("button", { name: "Suggest with AI" }).click();
    await expect(operator.locator(".copilot p")).toHaveText(
      "Support is available Monday–Friday, 09:00–17:00 UTC.",
    );
    await expect(
      frame.getByText("Support is available Monday–Friday, 09:00–17:00 UTC.", {
        exact: true,
      }),
    ).toHaveCount(0);
    await operator.getByRole("button", { name: "Insert into reply" }).click();
    await operator.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      frame.getByText("Support is available Monday–Friday, 09:00–17:00 UTC.", {
        exact: true,
      }),
    ).toBeVisible();
    await visitorContext.setOffline(true);
    await frame
      .getByRole("textbox", { name: "Write a message…" })
      .fill("Survives offline reload");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await expect(frame.getByText("Not sent — retry")).toBeVisible();
    await visitorContext.setOffline(false);
    await visitor.reload();
    await frame.getByRole("button", { name: "Chat with us" }).click();
    await expect(
      frame.getByText("Survives offline reload", { exact: true }),
    ).toBeVisible();
    await expect(
      operator
        .locator(".messages")
        .getByText("Survives offline reload", { exact: true }),
    ).toHaveCount(1);
  } finally {
    await visitorContext.close();
    await operatorContext.close();
  }
});
