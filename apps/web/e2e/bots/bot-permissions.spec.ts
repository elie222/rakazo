import { expect, test } from "@playwright/test";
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
  await rules.getByRole("group", { name: "Every site" }).getByText("Allow").click();
  const allowed = rules.getByTestId("approval-rules-always_allow");
  await expect(allowed).toContainText("Every site");
  await rules.getByRole("button", { name: "Add rule" }).click();
  await page.getByRole("option", { name: "Create space" }).click();
  await expect(rules.getByTestId("approval-rules-require_approval")).toContainText("Create space");
  await allowed.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "bot-approval-rules-light");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await captureScreenshot(page, testInfo, "bot-approval-rules-dark");

  await page.reload();
  await openBotSettings(page);
  await expect(allowed).toContainText("Every site");
  expect(await rpc(page, "approvalRules/list", { scope: "account" })).toEqual([]);
});
