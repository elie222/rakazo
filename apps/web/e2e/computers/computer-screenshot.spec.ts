import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, openBotPanel, signup } from "../helpers/helpers";

test("the full-window computer saves a screenshot of the bot's screen", async ({
  page,
}, testInfo) => {
  await signup(page, `screenshot-${Date.now()}@rakazo.test`, "password12", "Shots");
  await completeOnboarding(page);

  await openBotPanel(page);
  await page.getByTestId("side-panel").getByTestId("computer-preview-open").click();
  const fileName = /^screen-[\d-]+\.(png|jpg|webp)$/;
  const failed = page.getByText("Could not save screenshot", { exact: true });
  const chrome = page.getByTestId("computer-chrome");
  const headerSave = chrome.getByRole("button", { name: "Save screenshot", exact: true });
  await expect(headerSave).toBeVisible();
  const fromHeader = page.waitForEvent("download");
  await headerSave.click();
  expect((await fromHeader).suggestedFilename()).toMatch(fileName);
  await expect(failed).toHaveCount(0);

  // In control the header gives way to the control bar, and Save screenshot moves into More.
  await chrome.getByRole("button", { name: "Take control", exact: true }).click();
  const bar = page.getByTestId("computer-control-bar");
  await bar.getByRole("button", { name: "More", exact: true }).click();
  const save = page.getByRole("button", { name: "Save screenshot", exact: true });
  await expect(save).toBeVisible();
  await captureScreenshot(page, testInfo, "computer-save-screenshot");

  const download = page.waitForEvent("download");
  await save.click();
  expect((await download).suggestedFilename()).toMatch(fileName);
  await expect(failed).toHaveCount(0);
});
