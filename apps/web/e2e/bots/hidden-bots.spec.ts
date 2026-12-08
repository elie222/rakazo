import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, rpc, signup } from "../helpers/helpers";

test("a hidden bot moves from the sidebar list to the Hidden shelf", async ({ page }, testInfo) => {
  await signup(page, `hidden-bots-${Date.now()}@rakazo.test`, "password12", "Test User");
  await completeOnboarding(page);

  const name = "Research Helper";
  const { id } = await rpc<{ id: string }>(page, "bots/create", { name, computerMode: "team" });
  await page.reload();

  const sidebar = page.locator("aside").first();
  const roster = sidebar.locator("[data-sidebar-group]");
  const bot = roster.locator(`[data-roster-bot-id="${id}"]`);
  await expect(roster.getByRole("button", { name: /^Chief/ })).toBeVisible();

  await bot.click({ button: "right" });
  const hide = page.getByRole("menuitem", { name: "Hide", exact: true });
  await expect(hide).toBeVisible();
  await captureScreenshot(page, testInfo, "hidden-bots-hide-menu");

  await hide.click();
  await expect(bot).toHaveCount(0);
  const shelf = sidebar.getByRole("button", { name: /^Hidden/ });
  await expect(shelf).toHaveAttribute("aria-expanded", "false");
  await shelf.click();

  const hiddenBot = sidebar.getByRole("button", { name, exact: true });
  await expect(hiddenBot).toBeVisible();
  await hiddenBot.hover();
  const show = sidebar.getByRole("button", { name: `Show ${name}`, exact: true });
  await expect(show).toBeVisible();
  await expect(show).toHaveCSS("position", "static");
  await captureScreenshot(page, testInfo, "hidden-bots-hidden-shelf");
});
