import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  rpc,
  signup,
} from "../helpers/helpers";

test("command palette switches bots and runs actions", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `cmdk-bots-${stamp}@rakazo.test`, "password12", "CmdK Bots");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);

  const firstBotId = activeBotId(page);
  const firstBotOption = page.getByTestId(`command-palette-bot-${firstBotId}`);
  const researcher = await rpc<{ id: string }>(page, "bots/create", {
    name: "Researcher",
    description: "Finds sources and writes briefs.",
    instructions: "",
    notifyOnFinish: true,
    computerMode: "team",
  });
  await page.reload();
  await page.waitForURL(/\/app\/[^/]+$/);
  await expect(
    page
      .locator("aside")
      .first()
      .getByRole("button", { name: /^Researcher/ }),
  ).toBeVisible();

  await page.keyboard.press("ControlOrMeta+K");
  const palette = page.getByTestId("command-palette");
  const dialog = page.getByRole("dialog", { name: "Command menu" });
  await expect(dialog).toBeVisible();
  await expect(palette).toBeVisible();
  await expect(firstBotOption).toBeVisible();
  await expect(page.getByRole("option", { name: /Researcher/ })).toBeVisible();
  await captureScreenshot(page, testInfo, "command-palette-bots");

  const search = page.getByTestId("command-palette-search");
  await expect(search).toBeFocused();
  await palette.locator('[data-slot="input-group-addon"] svg').click();
  await expect(search).toBeFocused();
  await page.keyboard.type("Research");
  await expect(search).toHaveValue("Research");
  await captureScreenshot(page, testInfo, "command-palette-icon-focus");
  await expect(page.getByRole("option", { name: /Researcher/ })).toBeVisible();
  await expect(firstBotOption).toHaveCount(0);
  await captureScreenshot(page, testInfo, "command-palette-filtered");

  await page.getByRole("option", { name: /Researcher/ }).click();
  await expect(dialog).toBeHidden();
  await page.waitForURL(new RegExp(`/app/${researcher.id}$`));
  expect(activeBotId(page)).toBe(researcher.id);
  await expect(page.getByRole("combobox", { name: "Message Researcher" })).toBeVisible();

  await page.keyboard.press("ControlOrMeta+K");
  await expect(dialog).toBeVisible();
  await firstBotOption.click();
  await page.waitForURL(new RegExp(`/app/${firstBotId}$`));
  expect(activeBotId(page)).toBe(firstBotId);

  await page.keyboard.press("ControlOrMeta+K");
  const lightTheme = page.getByTestId("command-palette-action-appearance-light");
  await lightTheme.scrollIntoViewIfNeeded();
  await expect(lightTheme).toBeVisible();
  await captureScreenshot(page, testInfo, "command-palette-actions");
  await lightTheme.click();
  await expect(dialog).toBeHidden();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  await page.keyboard.press("ControlOrMeta+K");
  await search.fill("models");
  await expect(page.getByRole("option", { name: "Settings: Models" })).toBeVisible();
  await expect(firstBotOption).toHaveCount(0);
  await page.getByRole("option", { name: "Settings: Models" }).click();
  await page.waitForURL(/[?&]settings=models/);
});

test("a bot named in another script stays beside its picture", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `cmdk-names-${stamp}@rakazo.test`, "password12", "CmdK Names");
  await completeOnboarding(page);
  const { id } = await rpc<{ id: string }>(page, "bots/create", {
    name: "مساعد السفر",
    description: "Books flights and hotels",
    instructions: "",
    notifyOnFinish: true,
    computerMode: "team",
  });
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);
  await expect(
    page
      .locator("aside")
      .first()
      .getByRole("button", { name: /^مساعد السفر/ }),
  ).toBeVisible();
  await page.keyboard.press("ControlOrMeta+K");
  const option = page.getByTestId(`command-palette-bot-${id}`);
  const name = option.getByText("مساعد السفر", { exact: true });
  const description = option.getByText("Books flights and hotels", { exact: true });
  await expect(name).toBeVisible();
  await expect(description).toBeVisible();
  await captureScreenshot(page, testInfo, "command-palette-name-in-another-script");

  // Where the words start, not their box: a box as wide as the row hides the gap.
  const wordsStart = (element: Element) => {
    const words = document.createRange();
    words.selectNodeContents(element);
    return words.getBoundingClientRect().left;
  };
  const gap = (await name.evaluate(wordsStart)) - (await description.evaluate(wordsStart));
  expect(Math.abs(gap)).toBeLessThan(4);
});
