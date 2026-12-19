import type { Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  rpc,
  signup,
} from "../helpers/helpers";

test("lists a trusted site in Settings and removes it", async ({ page }, testInfo) => {
  await signup(page, `trusted-sites-${Date.now()}@rakazo.test`, "password12", "Trusted sites");
  await completeOnboarding(page);
  await rpc(page, "trustedLinkSites/trust", { url: "https://example.com/" });
  const settings = await openUserSettings(page);
  const group = settings.getByTestId("trusted-link-sites");
  const remove = group.getByRole("button", { name: "Remove example.com", exact: true });
  await expect(remove).toBeEnabled();
  await remove.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "trusted-link-sites-settings");
  await remove.click();
  await expect(remove).toHaveCount(0);
});

async function setOpenLinksWithoutPrompt(page: Page, on: boolean, testInfo?: TestInfo) {
  const settings = await openUserSettings(page);
  const toggle = settings.getByTestId("open-links-without-prompt-toggle");
  await toggle.scrollIntoViewIfNeeded();
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", String(on));
  if (testInfo) await captureScreenshot(page, testInfo, "open-links-without-prompt-setting");
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
}

test("opens chat links without the prompt while the setting is on", async ({ page }, testInfo) => {
  // The linked site is stubbed, so the test never leaves the machine.
  await page
    .context()
    .route(/^https:\/\/docs\.example\.test\//, (route) => route.fulfill({ body: "Docs" }));
  await signup(page, `open-links-${Date.now()}@rakazo.test`, "password12", "Open links");
  await completeOnboarding(page);
  // The scripted runtime echoes the prompt back as its reply.
  const composer = page.getByRole("combobox", { name: /^Message/ });
  await composer.fill("[Docs](https://docs.example.test/a) and [Bad](javascript:alert(1))");
  await composer.press("Enter");
  const bubble = page.getByTestId("message-bot-bubble").last();
  const docs = bubble.getByRole("link", { name: "Docs", exact: true });
  await expect(docs).toBeVisible({ timeout: 20_000 });
  const confirm = page.getByRole("alertdialog", { name: "Open external link?" });

  await docs.click();
  await expect(confirm).toBeVisible();
  await captureScreenshot(page, testInfo, "open-links-prompt-default");
  await confirm.getByRole("button", { name: "Cancel" }).click();

  await setOpenLinksWithoutPrompt(page, true, testInfo);
  // Saved on the account, so it holds after a reload.
  await page.reload();
  await expect(docs).toBeVisible({ timeout: 20_000 });
  const [popup] = await Promise.all([page.context().waitForEvent("page"), docs.click()]);
  await popup.waitForLoadState();
  expect(popup.url()).toBe("https://docs.example.test/a");
  await popup.close();
  await expect(confirm).toHaveCount(0);
  // An unsafe scheme is still never a link, setting or not.
  await expect(bubble.getByRole("link", { name: "Bad" })).toHaveCount(0);
  await expect(bubble.locator('a[href^="javascript:"]')).toHaveCount(0);

  await setOpenLinksWithoutPrompt(page, false);
  await docs.click();
  await expect(confirm).toBeVisible();
});
