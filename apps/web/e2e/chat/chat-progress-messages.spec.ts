import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

const viewports = [
  { name: "desktop-1440x900", width: 1440, height: 900, clearance: 84 },
  { name: "mobile-390x844", width: 390, height: 844, clearance: 80 },
];
const states = [
  { name: "active", live: true, reply: "Still finding a free slot…" },
  { name: "complete", live: false, reply: "Tuesday afternoon is free." },
];

test("chat shows mid-turn progress without Working…", async ({ page }, testInfo) => {
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    for (const state of states) {
      await page.goto(`/e2e/fixtures/chat-progress-messages.html?live=${state.live ? 1 : 0}`);
      const transcriptPadding = await page
        .getByTestId("transcript")
        .evaluate((element) => Number.parseFloat(getComputedStyle(element).paddingTop));
      expect(transcriptPadding).toBe(viewport.clearance);
      const bubbles = page.getByTestId("message-bot-bubble");
      await expect(bubbles).toHaveCount(2);
      await expect(page.getByText("Chief", { exact: true })).toHaveCount(1);
      await expect(bubbles.nth(0)).toHaveText("Checking your calendars…");
      await expect(bubbles.nth(1)).toHaveText(state.reply);
      await expect(
        page.locator('[data-message-id="bot-progress"]').getByTestId("message-hover-actions"),
      ).toHaveCount(1);
      await expect(page.locator(".rk-chat-markdown-streaming")).toHaveCount(state.live ? 1 : 0);
      await expect(page.getByTestId("tool-activity")).toHaveCount(0);
      // Each message's actions and the transcript keep an empty live region mounted
      // ("Copied", reply announcements); none of them may announce work.
      await expect(page.getByRole("status").filter({ hasText: /\S/ })).toHaveCount(0);
      await expect(page.getByText("Working…")).toHaveCount(0);
      await expect(page.getByText("Done")).toHaveCount(0);
      await expect(page.locator("body")).toHaveJSProperty("scrollWidth", viewport.width);
      await captureScreenshot(page, testInfo, `${state.name}-${viewport.name}`);
    }
  }
});

test("quota wait preserves the unfinished response", async ({ page }, testInfo) => {
  const partial =
    "You have three appointments next week. Your first appointment is on Monday morning.";

  for (const viewport of viewports) {
    await page.setViewportSize(viewport);

    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await page.goto("/e2e/fixtures/chat-progress-messages.html?quota=waiting");

      await expect(page.getByText(partial, { exact: true })).toBeVisible();

      const waiting = page.getByText(/^Usage limit reached\. Retrying at /);
      await expect(waiting).toHaveCount(1);
      await expect(waiting).toBeVisible();

      await expect(page.getByText("Working…", { exact: true })).toHaveCount(0);
      await expect(page.locator("body")).toHaveJSProperty("scrollWidth", viewport.width);

      await captureScreenshot(page, testInfo, `quota-wait-${viewport.name}-${theme}`);

      await page.goto("/e2e/fixtures/chat-progress-messages.html?quota=resumed");

      await expect(page.getByText(partial, { exact: true })).toBeVisible();
      await expect(waiting).toHaveCount(0);
    }
  }
});
