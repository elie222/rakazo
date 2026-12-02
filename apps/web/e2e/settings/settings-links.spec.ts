import { expect, test } from "@playwright/test";
import { activeBotId, captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

test("a bot's settings link opens Settings at the control it names", async ({ page }, testInfo) => {
  await signup(page, `settings-link-${Date.now()}@rakazo.test`, "password12", "Settings Link");
  await completeOnboarding(page);
  await page.waitForURL(/\/app\/[^/]+$/);
  const botId = activeBotId(page);

  // The chat paints from the bootstrap payload and refreshes through threads/get; add a bot
  // message with a settings link to whichever serves the thread.
  const withSettingsLink = (snap: Record<string, unknown>) => {
    const messages = (snap.messages as unknown[]) ?? [];
    if (messages.some((message) => (message as { id?: string }).id === "msg-settings-link"))
      return snap;
    return {
      ...snap,
      messages: [
        ...messages,
        {
          id: "msg-settings-link",
          threadId: snap.threadId,
          seq: Math.max(Number(snap.cursor ?? 0), 0) + 1,
          role: "bot",
          botId,
          blocks: [
            {
              kind: "text",
              text: "Turn on [Load web images automatically](settings:general/load-web-images) to see pictures in replies.",
            },
          ],
          createdAt: new Date().toISOString(),
        },
      ],
    };
  };
  await page.route(/\/rpc\/(bootstrap|threads\/get)$/, async (route) => {
    const response = await route.fetch();
    const parsed = (await response.json()) as { json?: Record<string, unknown> };
    let json = parsed.json;
    if (!json) {
      await route.fulfill({ response });
      return;
    }
    const thread = json.thread as Record<string, unknown> | undefined;
    if (thread?.threadId) json.thread = withSettingsLink(thread);
    else if (json.threadId) json = withSettingsLink(json);
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ json }) });
  });
  await page.reload();

  const message = page.locator('[data-message-id="msg-settings-link"]');
  await expect(message).toBeVisible({ timeout: 20_000 });
  await message.getByRole("button", { name: "Load web images automatically" }).click();

  const settings = page.getByTestId("user-settings");
  await expect(settings).toHaveAttribute("data-settings-section", "general");
  await expect(page).toHaveURL(/[?&]setting=load-web-images/);
  const row = settings.locator('[data-setting="load-web-images"]');
  await expect(row).toHaveAttribute("data-highlighted", "");
  await expect(row).toBeInViewport();
  await captureScreenshot(page, testInfo, "settings-link-control");
});
