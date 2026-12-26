import { expect, test } from "@playwright/test";
import { deferred } from "@rakazo/core/test-async";
import {
  captureScreenshot,
  completeOnboarding,
  openBotSettings,
  rpc,
  signup,
} from "../helpers/helpers";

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

test("a bot's own approval rules allow it every site and stay out of the account's", async ({
  page,
}, testInfo) => {
  await signup(page, `bot-rules-${Date.now()}@rakazo.test`, "password12", "Tester");
  await completeOnboarding(page);
  await openBotSettings(page);

  const rules = page.getByTestId("bot-settings").getByTestId("approval-settings");
  await rules.getByRole("button", { name: "Add rule" }).click();
  await captureScreenshot(page, testInfo, "bot-approval-rule-picker");
  await page.getByRole("option", { name: "Every site" }).click();
  const everySite = rules.getByRole("group", { name: "Every site" });
  const allow = everySite.getByRole("button", { name: "Allow" });
  await expect(allow).toHaveAttribute("aria-pressed", "true");
  await allow.press("ArrowRight");
  await page.keyboard.press("Enter");
  const ask = everySite.getByRole("button", { name: "Ask" });
  await expect(ask).toHaveAttribute("aria-pressed", "true");
  await expect(ask).toBeFocused();
  await allow.click();
  await expect(allow).toHaveAttribute("aria-pressed", "true");
  await expect(allow).toBeFocused();
  await rules.getByRole("button", { name: "Add rule" }).click();
  await page.getByRole("option", { name: "Create space" }).click();
  const createSpace = rules.getByRole("group", { name: "Create space" });
  await expect(createSpace.getByRole("button", { name: "Ask" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(rules.getByRole("button", { name: "Add rule" })).toBeFocused();
  await everySite.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "bot-approval-rules-light");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await captureScreenshot(page, testInfo, "bot-approval-rules-dark");

  // Folding Settings away and back shows the same one section.
  const settings = page.getByTestId("bot-settings-advanced").getByRole("button", {
    name: "Settings",
    exact: true,
  });
  await settings.click();
  await expect(rules).toHaveCount(0);
  await settings.click();
  await expect(rules).toHaveCount(1);
  await expect(allow).toHaveAttribute("aria-pressed", "true");

  await page.reload();
  await openBotSettings(page);
  await expect(allow).toHaveAttribute("aria-pressed", "true");
  expect(await rpc(page, "approvalRules/list", { scope: "account" })).toEqual([]);

  const resume = deferred();
  let writes = 0;
  await page.route("**/rpc/approvalRules/set", async (route) => {
    writes++;
    await resume.promise;
    await route.continue();
  });
  const first = createSpace.getByRole("button", { name: "Block" });
  const second = everySite.getByRole("button", { name: "Block" });
  await first.click();
  await expect(first).toBeFocused();
  await expect(second).toBeDisabled();
  await expect(rules.getByRole("button", { name: "Remove Every site" })).toBeDisabled();
  await second.press("Enter");
  resume.resolve();
  await expect(first).toHaveAttribute("aria-pressed", "true");
  await expect(second).toBeEnabled();
  await expect(second).toBeFocused();
  expect(writes).toBe(1);
  await second.press("Enter");
  await expect(second).toHaveAttribute("aria-pressed", "true");
  expect(writes).toBe(2);
  await allow.click();
  await expect(allow).toHaveAttribute("aria-pressed", "true");
  await page.unroute("**/rpc/approvalRules/set");

  const failed = deferred();
  await page.route("**/rpc/approvalRules/set", async (route) => {
    await failed.promise;
    await route.fulfill({ status: 502 });
  });
  await ask.click();
  await settings.click();
  await expect(rules).toHaveCount(0);
  failed.resolve();
  await expect(page.getByText("Could not reach the server", { exact: true })).toBeVisible();
  await settings.click();
  await expect(allow).toHaveAttribute("aria-pressed", "true");

  await rules.getByRole("button", { name: "Remove Create space" }).click();
  await expect(createSpace).toHaveCount(0);
  await rules.getByRole("button", { name: "Remove Every site" }).press("Enter");
  await expect(everySite).toHaveCount(0);
  await expect(rules.getByRole("button", { name: "Add rule" })).toBeFocused();
});
