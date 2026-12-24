import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, openBotSettings, signup } from "../helpers/helpers";

test("bot settings shows Permissions with Use my computer and persists toggling it", async ({
  page,
}, testInfo) => {
  await signup(page, `bot-permissions-${Date.now()}@rakazo.test`, "password12", "Tester");
  await completeOnboarding(page);
  await openBotSettings(page);

  const useComputer = page.getByRole("switch", { name: "Use my computer" });
  const manageBots = page.getByRole("switch", { name: "Manage other bots" });
  await expect(useComputer).toBeVisible();
  await expect(useComputer).toBeChecked();
  await expect(manageBots).toBeVisible();
  await expect(manageBots).toBeChecked();

  await useComputer.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "bot-permissions-light");

  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => {
    document.documentElement.classList.add("dark");
  });
  await captureScreenshot(page, testInfo, "bot-permissions-dark");

  await useComputer.click();
  await expect(useComputer).not.toBeChecked();
  await expect(useComputer).toBeEnabled();

  await page.reload();
  await openBotSettings(page);
  await expect(useComputer).not.toBeChecked();
});
