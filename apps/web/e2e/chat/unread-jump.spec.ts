import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  rpc,
  signup,
} from "../helpers/helpers";

// Runs in pull-request CI (message-jump.spec is nightly-only) so the unread pill gets a screenshot.
test("a reader opening a chat with unread messages above can jump to the New divider", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const stamp = Date.now();
  await signup(page, `unread-jump-${stamp}@rakazo.test`, "password12", "Unread Jump Tester");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await rpc(page, "onboarding/dismissFocus", { botId });

  const otherBot = await rpc<{ id: string }>(page, "bots/create", {
    name: "Other Bot",
    description: "",
    instructions: "",
    notifyOnFinish: true,
    computerMode: "team",
  });

  const transcript = page.getByTestId("transcript");
  const rows = transcript.locator("[data-message-id]");
  // Persist one early bot reply first so the unread target is guaranteed to sit near the top.
  await rpc(page, "threads/send", {
    botId,
    text: `Unread jump opener ${stamp}\nline two\nline three`,
    clientNonce: `uj-${stamp}-0`,
  });
  let firstUnreadId: string | undefined;
  await expect
    .poll(
      async () => {
        const thread = await rpc<{ messages: Array<{ id: string; role: string }> }>(
          page,
          "threads/get",
          { botId },
        );
        firstUnreadId = thread.messages.find(
          (message, index) =>
            index > 0 &&
            message.role === "bot" &&
            !message.id.startsWith("progress:") &&
            !message.id.startsWith("subagent:"),
        )?.id;
        return Boolean(firstUnreadId);
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  if (!firstUnreadId) throw new Error("expected a persisted bot reply after the opener");

  for (let i = 1; i <= 9; i++) {
    await rpc(page, "threads/send", {
      botId,
      text: `Unread jump note ${i} ${stamp}\nline two\nline three\nline four`,
      clientNonce: `uj-${stamp}-${i}`,
    });
  }
  const firstUnreadRow = transcript.locator(`[data-message-id="${firstUnreadId}"]`);
  await expect(firstUnreadRow).toBeAttached({ timeout: 20_000 });
  await expect(firstUnreadRow).not.toBeInViewport({ timeout: 20_000 });
  await expect
    .poll(() => transcript.evaluate((el) => el.scrollHeight - el.clientHeight), { timeout: 20_000 })
    .toBeGreaterThan(400);
  await rpc(page, "threads/stop", { botId }).catch(() => {});

  // Switch away, mark the early reply unread, then return to open a fresh visit.
  await page.goto(`/app/${otherBot.id}`);
  await page.waitForURL(new RegExp(`/app/${otherBot.id}$`));
  await rpc(page, "threads/markUnread", { botId, messageId: firstUnreadId });

  await page.goto(`/app/${botId}`);
  await page.waitForURL(new RegExp(`/app/${botId}$`));
  await expect(rows.first()).toBeAttached({ timeout: 20_000 });

  const pill = page.getByTestId("jump-to-unread");
  const divider = page.getByTestId("unread-divider");
  await expect(pill).toBeVisible({ timeout: 15_000 });
  await expect(divider).not.toBeInViewport();
  await captureScreenshot(page, testInfo, "jump-to-unread-pill");

  await pill.click();
  await expect(pill).toBeHidden();
  await expect(divider).toBeInViewport({ timeout: 10_000 });
  await captureScreenshot(page, testInfo, "jump-to-unread-landed");
});
