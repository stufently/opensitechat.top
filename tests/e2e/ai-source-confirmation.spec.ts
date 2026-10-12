import { test, expect } from "@playwright/test";

test("changed sources require human confirmation and attributed retries survive reload", async ({
  browser,
  request,
}, info) => {
  const fixture = await (
    await request.get("http://localhost:6433/fixture")
  ).json();
  const visitorContext = await browser.newContext(),
    staffContext = await browser.newContext();
  const staff = await staffContext.newPage();
  const headers = { origin: "http://localhost:6432" };
  const siteURL = `/api/v1/workspaces/${fixture.workspace}/sites/${fixture.site}`;
  let source:
    | { id: string; current_version_id: string; version: number }
    | undefined;
  let unpublished = false;
  try {
    const visitor = await visitorContext.newPage();
    await visitor.goto("http://localhost:6433");
    const widget = visitor.frameLocator('iframe[title="OpenSiteChat support"]');
    await widget.getByRole("button", { name: "Chat with us" }).click();
    const question = `Support hours source confirmation ${info.project.name}`;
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
      .getByRole("button", { name: "Suggest with AI", exact: true })
      .click();
    await expect(
      staff
        .locator(".copilot")
        .getByText("Support is available Monday–Friday, 09:00–17:00 UTC.", {
          exact: true,
        }),
    ).toBeVisible();
    await staff
      .getByRole("button", { name: "Insert into reply", exact: true })
      .click();
    const sources = await (
      await staff.request.get(`${siteURL}/knowledge`)
    ).json();
    source = sources.items.find(
      (item: { title: string }) => item.title === "Support hours",
    );
    expect(source).toBeDefined();
    expect(
      (
        await staff.request.post(
          `${siteURL}/knowledge/${source!.id}/unpublish`,
          { headers, data: { expected_version: source!.version } },
        )
      ).status(),
    ).toBe(200);
    unpublished = true;
    await staff.getByRole("button", { name: "Send", exact: true }).click();
    const acknowledgement = staff.getByRole("checkbox", {
      name: "I checked the changed sources and accept responsibility for this reply.",
      exact: true,
    });
    await expect(acknowledgement).toBeVisible();
    await expect(
      staff.getByRole("button", { name: "Send", exact: true }),
    ).toBeDisabled();
    const edited = `Human checked revised support answer ${info.project.name}`;
    await staff.getByRole("textbox", { name: "Write a reply…" }).fill(edited);
    await acknowledgement.check();
    let firstPayload: any, replayPayload: any;
    await staffContext.route("**/conversations/*/messages", async (route) => {
      if (!firstPayload) {
        firstPayload = route.request().postDataJSON();
        await route.fetch();
        await route.abort("failed");
      } else {
        replayPayload = route.request().postDataJSON();
        await route.continue();
      }
    });
    await staff.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      staff.getByRole("button", { name: "Try again", exact: true }),
    ).toBeVisible();
    await staff.reload();
    await staff
      .locator(".conversation-item")
      .filter({ hasText: edited })
      .click();
    await staff.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(
      staff.getByRole("textbox", { name: "Write a reply…" }),
    ).toHaveValue("");
    expect(firstPayload.ai_run_id).toMatch(/^[a-f0-9-]{36}$/i);
    expect(firstPayload.ai_source_changed_ack).toBe(true);
    expect(replayPayload).toEqual(firstPayload);
    await expect(widget.getByText(edited, { exact: true })).toHaveCount(1);
  } finally {
    if (source && unpublished) {
      const current = (
        await (await staff.request.get(`${siteURL}/knowledge`)).json()
      ).items.find((item: { id: string }) => item.id === source!.id);
      expect(
        (
          await staff.request.post(
            `${siteURL}/knowledge/${source.id}/publish`,
            {
              headers,
              data: {
                expected_version: current.version,
                version_id: source.current_version_id,
              },
            },
          )
        ).status(),
      ).toBe(200);
    }
    await Promise.allSettled([visitorContext.close(), staffContext.close()]);
  }
});
