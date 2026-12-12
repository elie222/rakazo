import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  openBotPanel,
  openUserSettings,
  signup,
} from "../helpers/helpers";

test("the bot events lab adds a routine trigger for a bot's events", async ({ page }, testInfo) => {
  await signup(page, `routine-bot-event-${Date.now()}@rakazo.test`, "password12", "Tester");
  await completeOnboarding(page);
  await openBotPanel(page);
  await page.getByTestId("routine-create-button").click();
  await page.getByRole("button", { name: "Add trigger" }).click();
  await expect(page.getByRole("menuitem", { name: "Bot event" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByTestId("side-panel").getByRole("button", { name: "Close", exact: true }).click();

  const settings = await openUserSettings(page, "labs");
  await settings.getByTestId("lab-bot_events-toggle").click();
  await expect(settings.getByTestId("lab-bot_events-toggle")).toBeChecked();
  await settings.getByRole("button", { name: "Close user settings" }).click();
  await expect(settings).toBeHidden();

  await openBotPanel(page);
  await page.getByTestId("routine-create-button").click();
  await page.getByRole("button", { name: "Add trigger" }).click();
  await page.getByRole("menuitem", { name: "Bot event" }).click();
  const card = page.getByTestId("routine-space-event-card");
  await chooseOption(card.getByLabel("Bot", { exact: true }), { index: 0 });
  await expect(card).toContainText("This bot hasn't sent an event yet.");
  await captureScreenshot(page, testInfo, "routine-bot-event-card");
});
