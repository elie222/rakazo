import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  openBotSettings,
  openUserSettings,
  signup,
} from "../helpers/helpers";

test("the short texts lab adds a per-bot switch that saves", async ({ page }, testInfo) => {
  await signup(page, `brief-updates-${Date.now()}@autobots.test`, "password12", "Tester");
  await completeOnboarding(page);
  await openBotSettings(page);
  const briefUpdates = page.getByRole("switch", { name: "Reply in short texts" });
  await expect(briefUpdates).toHaveCount(0);

  const settings = await openUserSettings(page, "labs");
  await settings.getByTestId("lab-brief_updates-toggle").click();
  await expect(settings.getByTestId("lab-brief_updates-toggle")).toBeChecked();
  await expect(settings.getByTestId("lab-brief_updates-toggle")).toBeEnabled();
  await settings.getByRole("button", { name: "Close user settings" }).click();
  await expect(settings).toBeHidden();

  await openBotSettings(page);
  await briefUpdates.click();
  await expect(briefUpdates).toBeChecked();
  // The switch stays disabled until the save lands, so the reload below reads it.
  await expect(briefUpdates).toBeEnabled();
  await captureScreenshot(page, testInfo, "bot-settings-brief-updates");
  await page.reload();
  await openBotSettings(page);
  await expect(briefUpdates).toBeChecked();
});
