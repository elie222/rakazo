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

  const composer = page.getByRole("combobox", { name: /^Message / });
  await composer.fill("a draft from before");
  await openBotPanel(page);
  const preview = page.getByTestId("computer-preview");
  await preview.hover();
  await preview.getByTestId("computer-preview-open").click();
  const chrome = page.getByTestId("computer-chrome");
  await expect(chrome).toBeVisible();
  await captureScreenshot(page, testInfo, "computer-chat-hidden");

  await chrome.getByRole("button", { name: "Show chat", exact: true }).click();
  await expect(composer).toHaveValue("a draft from before");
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
  await page.keyboard.type(", continued");
  await expect(desktopInput).toHaveValue("for the computer");
  await expect(composer).toHaveValue("a draft from before, continued");
  await page.keyboard.press("Escape");
  await expect(chrome).toBeVisible();
  // Plain chat space takes no focus of its own.
  await page.getByTestId("transcript").click({ position: { x: 4, y: 40 } });
  await page.keyboard.press("Escape");
  await expect(chrome).toBeVisible();
  await captureScreenshot(page, testInfo, "computer-chat-beside");

  await chrome.getByRole("button", { name: "Hide chat", exact: true }).click();
  await chrome.getByRole("button", { name: "Show chat", exact: true }).click();
  await expect(composer).toHaveValue("a draft from before, continued");
  await page.getByRole("button", { name: "Close computer" }).click();
  await expect(chrome).toHaveCount(0);
  await expect(composer).toHaveValue("a draft from before, continued");

  // The choice is kept for the next time, and an approval can be answered there.
  await preview.hover();
  await preview.getByTestId("computer-preview-open").click();
  await expect(chrome.getByRole("button", { name: "Hide chat", exact: true })).toBeVisible();
  await composer.fill("write this to the destination crm as a note");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Allow once", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "computer-chat-approval");
  await page.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(page.getByText("Allowed once", { exact: true })).toBeVisible();
  await expect(chrome).toBeVisible();
});

test("teaching beside the chat records only what is aimed at the computer", async ({ page }) => {
  await signup(page, `computer-teach-${Date.now()}@rakazo.test`, "password12", "Computer Teach");
  await completeOnboarding(page);
  await openBotPanel(page);
  await page.getByTestId("computer-preview-open").click();
  const chrome = page.getByTestId("computer-chrome");
  await chrome.getByRole("button", { name: "Take control", exact: true }).click();
  await chrome.getByRole("button", { name: "Show chat", exact: true }).click();
  await chrome.getByTestId("teach-start-button").click();
  await page.getByTestId("teach-goal-input").fill("Export weekly CRM list");
  await page.getByRole("button", { name: "Start recording" }).click();
  const capture = page.getByTestId("teach-capture-overlay");
  await expect(capture).toBeVisible();

  const keys: string[] = [];
  page.on("request", (request) => {
    if (!request.url().endsWith("/rpc/computer/input")) return;
    const { json } = request.postDataJSON() as { json: { kind: string; payload: { key: string } } };
    if (json.kind === "key") keys.push(json.payload.key);
  });
  const composer = (await page.locator('textarea[name="chat-message"]').boundingBox())!;
  await page.mouse.click(composer.x + composer.width / 2, composer.y + composer.height / 2);
  await page.keyboard.type("abc");
  await page.getByTestId("transcript").click({ position: { x: 4, y: 40 } });
  await page.keyboard.type("def");
  await chrome.getByRole("button", { name: "Hide chat", exact: true }).click();
  await chrome.getByRole("button", { name: "Show chat", exact: true }).click();
  await capture.click({ position: { x: 200, y: 200 } });
  await page.keyboard.type("xyz");
  await expect.poll(() => keys.join("")).toBe("xyz");

  await page.getByTestId("teach-stop-overlay").click();
  await expect(chrome).toHaveCount(0);

  // The routine editor is behind the computer, so opening it from the chat leaves the computer.
  await page.getByTestId("computer-preview-open").click();
  await expect(chrome.getByRole("button", { name: "Hide chat", exact: true })).toBeVisible();
  await page
    .getByTestId("skill-draft-card")
    .getByRole("button", { name: "Add to routine" })
    .click();
  await expect(chrome).toHaveCount(0);
  await expect(page.getByTestId("side-panel")).toHaveAttribute("data-panel", "routine");
});
