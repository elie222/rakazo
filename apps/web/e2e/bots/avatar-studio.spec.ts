import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, openBotPanel, signup } from "../helpers/helpers";

test("bot settings open Avatar Studio on the Bot tab", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `avatar-studio-${stamp}@rakazo.test`, "password12", "Avatar Studio");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);

  await page.getByTestId("bot-settings-trigger").click();
  const settings = page.getByTestId("bot-settings");
  await expect(settings).toBeVisible();

  await settings.getByTestId("avatar-studio-trigger").click();
  const studio = page.getByTestId("avatar-studio");
  await expect(studio).toBeVisible();
  await expect(studio.getByText("Avatar Studio", { exact: true })).toBeVisible();
  await expect(studio.getByRole("tab", { name: "Bot", exact: true })).toBeVisible();
  await expect(studio.getByRole("tab", { name: "Upload", exact: true })).toBeVisible();
  await expect(studio.getByTestId("avatar-studio-bot-tab")).toBeVisible();

  const pack = studio.getByTestId("bot-style-select");
  await expect(pack).toHaveText("Original");
  const ownShape = studio.getByRole("button", { name: "Own shape", exact: true });
  const wedge = studio.getByRole("button", { name: "wedge", exact: true });
  await expect(ownShape).toHaveAttribute("aria-pressed", "true");
  await expect(wedge).toHaveAttribute("aria-pressed", "false");

  await wedge.click();
  await expect(wedge).toHaveAttribute("aria-pressed", "true");
  await expect(ownShape).toHaveAttribute("aria-pressed", "false");
  await expect(studio.locator(".rakazo-organic-avatar")).toHaveCount(2);

  await ownShape.click();
  await expect(ownShape).toHaveAttribute("aria-pressed", "true");
  await expect(wedge).toHaveAttribute("aria-pressed", "false");
  await expect(studio.locator(".rakazo-organic-avatar")).toHaveCount(3);
  await expect(studio.locator(".rakazo-mascot-avatar-eyes").first()).toBeVisible();

  await studio.getByRole("button", { name: "Amber Gold" }).click();
  await expect(ownShape).toHaveAttribute("aria-pressed", "true");
  await expect(wedge).toHaveAttribute("aria-pressed", "false");

  await wedge.click();
  await studio.getByRole("button", { name: "Use default", exact: true }).click();
  await expect(ownShape).toHaveAttribute("aria-pressed", "true");
  await expect(wedge).toHaveAttribute("aria-pressed", "false");
  await expect(studio.locator(".rakazo-organic-avatar")).toHaveCount(3);

  await captureScreenshot(page, testInfo, "avatar-studio-bot-tab");
  await pack.click();
  await page.getByTestId("avatar-packs").getByRole("button", { name: "Minimal" }).click();
  await expect(studio.locator(".rakazo-logo-avatar").first()).toBeVisible();
  await studio.getByRole("button", { name: "Save", exact: true }).click();
  await page.reload();
  await openBotPanel(page);
  await page.getByTestId("bot-settings").getByTestId("avatar-studio-trigger").click();
  await expect(pack).toHaveText("Minimal");
  await captureScreenshot(page, testInfo, "avatar-studio-rakazo-set");
  await pack.click();
  await page.getByTestId("avatar-packs").getByRole("button", { name: "Graphic" }).click();
  const sprout = studio.getByRole("button", { name: "Sprout", exact: true });
  const envelope = studio.getByRole("button", { name: "Envelope", exact: true });
  await sprout.click();
  await envelope.click();
  await captureScreenshot(page, testInfo, "avatar-studio-graphic");
  const saved = page.waitForResponse(
    (response) =>
      response.url().includes("/rpc/bots/update") &&
      response.ok() &&
      !!response.request().postData()?.includes("::wear_mail.sprout."),
  );
  await studio.getByRole("button", { name: "Save", exact: true }).click();
  await saved;
  await expect(
    page.getByTestId("bot-settings").getByTestId("avatar-studio-trigger").locator("img"),
  ).toBeVisible();
  await page.reload();
  await openBotPanel(page);
  await page.getByTestId("bot-settings").getByTestId("avatar-studio-trigger").click();
  await expect(sprout).toHaveAttribute("aria-pressed", "true");
  await expect(envelope).toHaveAttribute("aria-pressed", "true");
});
