import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  signup,
} from "../helpers/helpers";

test.use({ timezoneId: "Asia/Tokyo" });

test("account time zone picker shows UTC offsets", async ({ page }, testInfo) => {
  await signup(page, `timezone-picker-${Date.now()}@rakazo.test`, "password12", "Traveller");
  await completeOnboarding(page);

  const settings = await openUserSettings(page, "general");
  const picker = settings.getByTestId("timezone-select");
  const tokyo = "Asia/Tokyo (UTC+09:00)";
  await expect(picker).toHaveText(tokyo);
  await picker.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "timezone-picker-offset");

  await picker.click();
  const list = page.getByRole("listbox");
  const option = list.getByRole("option", { name: tokyo, exact: true });
  await expect(option).toBeVisible();
  await option.scrollIntoViewIfNeeded();
  await expect(option).toBeInViewport();
  await captureScreenshot(page, testInfo, "timezone-picker-options-open");

  await page.keyboard.press("Escape");
  await expect(list).toBeHidden();
});
