import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  expectStoredSend,
  rpc,
  signup,
} from "../helpers/helpers";

async function setupChat(page: Page, prefix: string) {
  await page.setViewportSize({ width: 1280, height: 720 });
  const stamp = Date.now();
  await signup(page, `${prefix}-${stamp}@rakazo.test`, "password12", "Unread Tester");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await rpc(page, "onboarding/dismissFocus", { botId });
  const transcript = page.getByTestId("transcript");
  const composer = page.getByRole("combobox", { name: /Message/ });
  const row = (kind: "user" | "bot", text: string) =>
    transcript
      .locator("[data-message-id]")
      .filter({ has: page.getByTestId(`message-${kind}-bubble`) })
      .filter({ hasText: text })
      .first();
  const anchorTag = `${prefix}-anchor-${stamp}`;
  await composer.fill(anchorTag);
  await composer.press("Enter");
  const anchorReply = row("bot", `i handled: ${anchorTag}`);
  await expect(anchorReply).toBeVisible({ timeout: 20_000 });
  await expectStoredSend(anchorReply);
  const anchorReplyId = await anchorReply.getAttribute("data-message-id");
  expect(anchorReplyId).toBeTruthy();
  return { stamp, botId, transcript, composer, row, anchorReply, anchorReplyId: anchorReplyId! };
}

test("in-page unread jump pill scrolls to New divider and stays dismissed", async ({
  page,
}, testInfo) => {
  const { stamp, botId, transcript, composer, row, anchorReplyId } = await setupChat(
    page,
    "unread-inpage",
  );

  for (let i = 1; i <= 10; i++) {
    await composer.fill(`Later note ${i} (${stamp}): line 1\nline 2\nline 3`);
    await composer.press("Enter");
    await expect(row("user", `Later note ${i} (${stamp})`)).toBeVisible({ timeout: 20_000 });
    await expect(row("bot", `i handled: Later note ${i} (${stamp})`)).toBeVisible({
      timeout: 20_000,
    });
  }
  await rpc(page, "threads/stop", { botId });
  await createNamedBot(page, "Other Bot");
  await rpc(page, "threads/markUnread", { botId, messageId: anchorReplyId });

  await page.goto(`/app/${botId}`);
  const pill = page.getByTestId("unread-jump-pill");
  await expect(pill).toBeVisible({ timeout: 20_000 });
  await expect(pill).toHaveText("New messages");
  await captureScreenshot(page, testInfo, "unread-jump-inpage-pill");

  await pill.click();
  const divider = transcript.getByTestId("unread-divider");
  await expect(divider).toBeInViewport({ timeout: 20_000 });
  await expect(pill).toHaveCount(0);

  await composer.fill(`follow-up-${stamp}`);
  await composer.press("Enter");
  await expect(pill).toHaveCount(0);
  await expect(divider).toHaveCount(0);
});

test("cross-page unread jump opens jumped window and pages forward back to live", async ({
  page,
}, testInfo) => {
  test.slow();
  const { stamp, botId, transcript, row, anchorReply, anchorReplyId } = await setupChat(
    page,
    "unread-cross",
  );

  for (let i = 0; i < 105; i++) {
    await rpc(page, "threads/send", {
      botId,
      text: `cross-filler-${stamp}-${i}`,
      clientNonce: `cf-${stamp}-${i}`,
    });
  }
  const tailRow = row("user", `cross-filler-${stamp}-104`);
  await expect(tailRow).toBeVisible({ timeout: 30_000 });
  await rpc(page, "threads/stop", { botId });
  await createNamedBot(page, "Helper Bot");
  await rpc(page, "threads/markUnread", { botId, messageId: anchorReplyId });

  await page.goto(`/app/${botId}`);
  const pill = page.getByTestId("unread-jump-pill");
  await expect(pill).toBeVisible({ timeout: 20_000 });

  const aroundJump = page.waitForResponse(
    (r) =>
      r.url().includes("/rpc/threads/messages") &&
      (r.request().postData() ?? "").includes('"around"'),
    { timeout: 15_000 },
  );
  await pill.click();
  expect((await aroundJump).ok()).toBe(true);

  await expect(transcript.getByTestId("unread-divider")).toBeInViewport({ timeout: 20_000 });
  await expect(anchorReply).toBeInViewport({ timeout: 20_000 });
  await expect(pill).toHaveCount(0);
  await captureScreenshot(page, testInfo, "unread-jump-cross-page-landed");

  await expect(page.getByRole("button", { name: "Jump to latest" })).toBeVisible();
  await expect
    .poll(
      async () => {
        if (await tailRow.isVisible().catch(() => false)) return true;
        await transcript.hover();
        await page.mouse.wheel(0, 4_000);
        return await tailRow.isVisible().catch(() => false);
      },
      { timeout: 25_000, intervals: [200] },
    )
    .toBe(true);
  await expect(tailRow).toBeVisible({ timeout: 20_000 });
});
