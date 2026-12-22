import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  createBotFromPicker,
  openBotSettings,
  openUserSettings,
  signup,
} from "../helpers/helpers";

test("the account default applies to new bots and each bot can override it", async ({
  page,
}, testInfo) => {
  await signup(page, `brief-updates-${Date.now()}@rakazo.test`, "password12", "Tester");
  await completeOnboarding(page);
  const settings = await openUserSettings(page, "general");
  const defaultSwitch = settings.getByTestId("short-replies-toggle");
  await expect(defaultSwitch).toBeChecked();
  await defaultSwitch.click();
  await expect(defaultSwitch).not.toBeChecked();
  await expect(defaultSwitch).toBeEnabled();
  await settings.getByRole("button", { name: "Close user settings" }).click();
  await expect(settings).toBeHidden();

  const briefUpdates = page.getByRole("switch", { name: "Reply in short texts" });
  await openBotSettings(page);
  await expect(briefUpdates).toBeChecked();
  await page.reload();
  await createBotFromPicker(page, { name: "Regular replies" });
  await openBotSettings(page);
  await expect(briefUpdates).not.toBeChecked();
  await briefUpdates.click();
  await expect(briefUpdates).toBeChecked();
  await expect(briefUpdates).toBeEnabled();
  await captureScreenshot(page, testInfo, "bot-settings-brief-updates");
  await page.reload();
  await openBotSettings(page);
  await expect(briefUpdates).toBeChecked();
});
