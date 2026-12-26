import type { Locator } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

async function expectRailBesideCard(row: Locator, cardId: string) {
  const card = row.getByTestId(cardId);
  const rail = row.getByTestId("message-hover-rail");
  // The transcript can still be scrolling as cards above render, moving another row under the pointer.
  await expect(async () => {
    await row.hover();
    await expect(rail).toHaveCSS("opacity", "1", { timeout: 1_000 });
  }).toPass();
  await expect
    .poll(async () => {
      const cardBox = await card.boundingBox();
      const railBox = await rail.boundingBox();
      if (!cardBox || !railBox) return null;
      return Math.round(railBox.x - cardBox.x - cardBox.width);
    })
    .toBe(4);
}

// 720px leaves 36px of slack beyond the narrowest column (684px) where a card and its actions fit.
test("card actions sit beside the card without scrolling the chat sideways", async ({
  page,
}, testInfo) => {
  for (const width of [1440, 1024, 720]) {
    await page.setViewportSize({ width, height: 900 });
    for (const { scenario, cardId, count } of [
      { scenario: "secrets", cardId: "secret-ask-card", count: 4 },
      { scenario: "rich", cardId: "mcp-approval-card", count: 1 },
      { scenario: "rich", cardId: "product-cards", count: 2 },
    ]) {
      await page.goto(`/e2e/fixtures/gallery.html?embed&scenario=${scenario}`);
      const transcript = page.getByTestId("transcript");
      const rows = page.locator("[data-message-id]").filter({ has: page.getByTestId(cardId) });
      await expect(rows).toHaveCount(count);
      expect(await transcript.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
      for (const row of await rows.all()) await expectRailBesideCard(row, cardId);
      expect(await transcript.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
      if (width === 1024 && scenario === "secrets") {
        await expectRailBesideCard(rows.first(), cardId);
        await captureScreenshot(page, testInfo, "secret-card-actions-beside-card");
      }
    }
  }
});

test("a reply taller than two screens can be answered from its last line", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1024, height: 340 });
  await page.goto("/e2e/fixtures/gallery.html?embed&scenario=text-styles");
  const row = page
    .locator("[data-message-id]")
    .filter({ has: page.getByTestId("message-bot-bubble") });
  const bubble = row.getByTestId("message-bot-bubble");
  const reply = row.getByRole("button", { name: "Reply", exact: true });
  expect((await bubble.boundingBox())!.height).toBeGreaterThan(680);
  await page.getByTestId("transcript").evaluate((node) => node.scrollTo(0, node.scrollHeight));
  await expect(async () => {
    await bubble.hover({ position: { x: 8, y: (await bubble.boundingBox())!.height - 8 } });
    await expect(row.getByTestId("message-hover-rail")).toHaveCSS("opacity", "1", {
      timeout: 1_000,
    });
  }).toPass();
  await expect(reply).toBeInViewport({ ratio: 1 });
  const bubbleBox = (await bubble.boundingBox())!;
  const replyBox = (await reply.boundingBox())!;
  expect(replyBox.x).toBeGreaterThanOrEqual(bubbleBox.x + bubbleBox.width);
  expect(bubbleBox.y + bubbleBox.height - replyBox.y - replyBox.height).toBeLessThan(12);
  await captureScreenshot(page, testInfo, "long-reply-actions-last-line");
});
