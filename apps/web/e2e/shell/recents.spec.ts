import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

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

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("closing Recents returns focus to the account menu it opened from", async ({ page }) => {
    const stamp = Date.now();
    await signup(page, `recents-focus-${stamp}@rakazo.test`, "password12", "Recents Focus");
    await completeOnboarding(page);
    await page.getByRole("button", { name: "Open navigation" }).click();
    const account = page.getByTestId("user-menu-trigger");
    await account.click();
    await page
      .locator('[data-slot="popover-content"]')
      .getByRole("button", { name: "Recents", exact: true })
      .click();
    await expect(page.getByTestId("recents")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(page.getByTestId("recents")).toHaveCount(0);
    await expect(account).toBeVisible();
    await expect(account).toBeFocused();

    // Opening a chat from Recents still closes the navigation drawer.
    await account.click();
    await page
      .locator('[data-slot="popover-content"]')
      .getByRole("button", { name: "Recents", exact: true })
      .click();
    await page.getByTestId("recents").getByTestId("recents-chat").first().click();
    await expect(page.getByTestId("recents")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Close navigation" })).toHaveCount(0);
  });
});
