import { expect, test } from "@playwright/test";
import {
  activeBotId,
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

test("a bot's own approval rules stay out of the account's", async ({ page }, testInfo) => {
  await signup(page, `bot-rules-${Date.now()}@rakazo.test`, "password12", "Tester");
  await completeOnboarding(page);
  await openBotSettings(page);

  const rules = page.getByTestId("bot-settings").getByTestId("approval-settings");
  const add = async (name: string) => {
    await rules.getByRole("button", { name: "Add rule" }).click();
    await page.getByRole("option", { name, exact: true }).click();
  };
  await rules.getByRole("button", { name: "Add rule" }).click();
  await captureScreenshot(page, testInfo, "bot-approval-rule-picker");
  await page.keyboard.press("Escape");
  await add("Every site");
  const everySite = rules.getByRole("group", { name: "Every site" });
  await everySite.getByRole("button", { name: "Allow" }).click();
  await expect(rules.getByTestId("approval-rules-always_allow")).toContainText("Every site");
  await add("Create space");
  await expect(rules.getByTestId("approval-rules-require_approval")).toContainText("Create space");
  await everySite.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "bot-approval-rules");

  await page.reload();
  await openBotSettings(page);
  await expect(rules.getByTestId("approval-rules-always_allow")).toContainText("Every site");
  expect(await rpc(page, "approvalRules/list", { scope: "account" })).toEqual([]);

  await rules.getByRole("button", { name: "Remove Every site" }).click();
  await expect(everySite).toHaveCount(0);
});

test("a card a bot's own rule raised opens that bot's rules", async ({ page }, testInfo) => {
  await signup(page, `bot-rule-card-${Date.now()}@rakazo.test`, "password12", "Tester");
  await completeOnboarding(page);
  await rpc(page, "approvalRules/set", {
    botId: activeBotId(page),
    effect: "require_approval",
    matchKind: "tool",
    matchValue: "shell",
  });
  await page.getByPlaceholder(/Message/).fill("run the shell command touch note.txt");
  await page.keyboard.press("Enter");
  const openRules = async () => {
    await page.getByRole("button", { name: "More approval options" }).click();
    await page.getByRole("menuitem", { name: "Approval settings…" }).click();
  };
  const settings = page.getByTestId("bot-settings");
  const rule = settings.getByRole("group", { name: "Shell", exact: true });
  const model = settings.getByRole("button", { name: /^Model/ });

  // With the panel closed, then already open with Settings folded away.
  await openRules();
  await expect(rule).toBeVisible();
  await expect(model).not.toBeFocused();
  await captureScreenshot(page, testInfo, "bot-rule-card-panel-closed");
  await page
    .getByTestId("bot-settings-advanced")
    .getByRole("button", { name: "Settings", exact: true })
    .click();
  await expect(rule).toHaveCount(0);
  await openRules();
  await expect(rule).toBeVisible();
  await expect(model).not.toBeFocused();
  await captureScreenshot(page, testInfo, "bot-rule-card-panel-open");
});
