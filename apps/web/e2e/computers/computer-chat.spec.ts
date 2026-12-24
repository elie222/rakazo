import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  openBotPanel,
  rpc,
  signup,
} from "../helpers/helpers";

test("the chat stays usable beside the fullscreen computer", async ({ page }, testInfo) => {
  await signup(page, `computer-chat-${Date.now()}@rakazo.test`, "password12", "Computer Chat");
  await completeOnboarding(page);
  await page.route("https://screen.example/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><title>Test desktop</title><body style="background:#345"><input aria-label="Desktop input">',
    }),
  );
  await page.route("**/rpc/computer/screenUrl", (route) =>
    route.fulfill({ json: { json: { url: "https://screen.example/vnc.html" } } }),
  );
  await rpc(page, "computer/boot", { botId: activeBotId(page) });

  const composer = page.locator('textarea[name="chat-message"]');
  await composer.fill("write this to the destination crm");
  await openBotPanel(page);
  const preview = page.getByTestId("computer-preview");
  await preview.hover();
  await preview.getByTestId("computer-preview-open").click();
  const chrome = page.getByTestId("computer-chrome");
  await expect(chrome).toBeVisible();
  await captureScreenshot(page, testInfo, "computer-chat-hidden");

  await chrome.getByRole("button", { name: "Show chat", exact: true }).click();
  const viewport = (await page.getByTestId("computer-viewport").boundingBox())!;
  const chat = (await page.locator("main").boundingBox())!;
  expect(viewport.x + viewport.width).toBe(chat.x);

  await chrome.getByRole("button", { name: "Take control", exact: true }).click();
  await expect(chrome.getByRole("button", { name: "Take control", exact: true })).toHaveCount(0);
  const desktopInput = page
    .frameLocator('iframe[title="Bot screen"]')
    .getByLabel("Desktop input", { exact: true });
  await desktopInput.click();
  await page.keyboard.type("for the computer");
  await composer.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" as a note");
  await expect(desktopInput).toHaveValue("for the computer");
  await expect(composer).toHaveValue("write this to the destination crm as a note");
  await captureScreenshot(page, testInfo, "computer-chat-beside");

  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Allow once", exact: true }).waitFor();
  await captureScreenshot(page, testInfo, "computer-chat-approval");
  await page.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(page.getByText("Allowed once", { exact: true })).toBeVisible();

  // Recording takes the keyboard, so the chat and its button step aside.
  await composer.fill("a draft");
  await chrome.getByTestId("teach-start-button").click();
  await page.getByTestId("teach-goal-input").fill("Export weekly CRM list");
  await page.getByRole("button", { name: "Start recording" }).click();
  await expect(page.getByTestId("teach-capture-overlay")).toBeVisible();
  await expect(page.locator("main[data-beside-computer]")).toHaveCount(0);
  await expect(chrome.getByRole("button", { name: /^(Show|Hide) chat$/ })).toHaveCount(0);
  await page.getByTestId("teach-stop-overlay").click();
  await expect(chrome).toHaveCount(0);
  await expect(composer).toHaveValue("a draft");

  // The panel is behind the computer, even one left open there, so the chat's name leaves it.
  await preview.hover();
  await preview.getByTestId("computer-preview-open").click();
  await expect(chrome.getByRole("button", { name: "Hide chat", exact: true })).toBeVisible();
  await page.getByTestId("bot-settings-trigger").click();
  await expect(chrome).toHaveCount(0);
  await expect(page.getByTestId("side-panel")).toHaveAttribute("data-panel", "settings");
});
