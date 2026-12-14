import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

test("Avatar Studio offers Undo after a live edit", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `avatar-studio-undo-${stamp}@rakazo.test`, "password12", "Avatar Undo");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);

  await page.getByTestId("bot-settings-trigger").click();
  await page.getByTestId("bot-settings").getByTestId("avatar-studio-trigger").click();
  const studio = page.getByTestId("avatar-studio");
  await expect(studio).toBeVisible();
  await expect(studio.getByRole("button", { name: "Undo", exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "avatar-studio-opened");

  await studio.getByRole("button", { name: "Color #FFAF38" }).click();
  await expect(studio.getByRole("button", { name: "Undo", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "avatar-studio-undo");
});
