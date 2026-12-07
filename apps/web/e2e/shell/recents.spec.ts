import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

test.use({ viewport: { width: 700, height: 900 } });

test("Recents month view lists the chats of the day picked", async ({ page }, testInfo) => {
  await page.goto("/e2e/fixtures/recents.html?view=month&theme=light");
  const recents = page.getByTestId("recents");
  await expect(recents.getByTestId("recents-period")).toHaveText("December 2026");
  await expect(recents.getByTestId("recents-day")).toHaveAttribute("data-day", "2026-12-07");

  await recents.getByRole("button", { name: "Previous month" }).click();
  await expect(recents.getByTestId("recents-period")).toHaveText("November 2026");
  await expect(recents.getByTestId("recents-day")).toHaveCount(0);

  await recents.locator('button[data-day]:not([data-recents-count="0"])').first().click();
  await expect(recents.getByTestId("recents-day")).toHaveCount(1);
  await expect(recents.getByTestId("recents-chat").first()).toBeVisible();
  await captureScreenshot(page, testInfo, "recents-month");
});

test("Recents year view opens the month picked in the month view", async ({ page }) => {
  await page.goto("/e2e/fixtures/recents.html?view=year&theme=light");
  const recents = page.getByTestId("recents");
  await expect(recents.getByTestId("recents-period")).toHaveText("2026");
  await recents.getByRole("button", { name: /^March 2026, / }).click();
  await expect(recents).toHaveAttribute("data-recents-view", "month");
  await expect(recents.getByTestId("recents-period")).toHaveText("March 2026");
});
