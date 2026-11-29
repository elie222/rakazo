import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  openBotPanel,
  openUserSettings,
  signup,
} from "../helpers/helpers";

test.use({ viewport: { width: 1440, height: 900 } });

test("lab off: the bot's computer opens in the small preview and full window as before", async ({
  page,
}, testInfo) => {
  await signup(page, `side-panel-off-${Date.now()}@rakazo.test`, "password12", "Panel Off");
  await completeOnboarding(page);

  await expect(page.getByTestId("side-panel-button")).toHaveCount(0);
  await openBotPanel(page);
  await expect(page.getByTestId("side-panel").getByTestId("computer-preview-open")).toBeVisible();
  await captureScreenshot(page, testInfo, "side-panel-lab-off");
  await page.getByTestId("side-panel").getByTestId("computer-preview-open").click();
  await expect(page.getByTestId("computer-chrome")).toBeVisible();
  await expect(page.getByTestId("computer-side-panel")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "side-panel-lab-off-full-window");
});

test("lab on: the bot's computer docks beside the chat, held in shared control", async ({
  page,
}, testInfo) => {
  await signup(page, `side-panel-on-${Date.now()}@rakazo.test`, "password12", "Panel On");
  await completeOnboarding(page);

  // Settings, Labs, Side panel.
  await page.getByTestId("user-menu-trigger").click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = await openUserSettings(page, "labs");
  const toggle = settings.getByTestId("lab-side-panel-toggle");
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await settings.getByRole("button", { name: "Close user settings" }).click();
  await expect(settings).toBeHidden();

  const button = page.getByTestId("side-panel-button");
  await expect(button).toBeVisible();
  await button.click();
  const panel = page.getByTestId("computer-side-panel");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("computer-side-panel-bar")).toBeVisible();
  await expect(page.getByTestId("computer-side-panel-screen")).toBeVisible();
  // The chat stays where it is; the full-window overlay does not open.
  await expect(page.getByTestId("computer-chrome")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "side-panel-lab-on");

  // mod+shift+j closes it again.
  await page.keyboard.press("ControlOrMeta+Shift+J");
  await expect(panel).toHaveCount(0);
});
