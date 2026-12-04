import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  openUserSettings,
  signup,
} from "../helpers/helpers";

test("captures the new and edit board ticket dialogs", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const title = "Ship the board";
  await signup(page, `board-dialog-${Date.now()}@rakazo.test`, "password12", "Board QA");
  await completeOnboarding(page);
  await createNamedBot(page, "Planner");

  await page.getByTestId("user-menu-trigger").click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = await openUserSettings(page, "labs");
  const boardLab = settings.getByTestId("lab-board-toggle");
  await boardLab.click();
  await expect(boardLab).toBeChecked();
  await expect(boardLab).toBeEnabled();
  await settings.getByRole("button", { name: "Close user settings" }).click();
  await expect(settings).toBeHidden();

  await page.getByTestId("app-rail").getByRole("link", { name: "Board" }).click();
  await page.getByRole("button", { name: "New ticket", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New ticket" });
  await expect(dialog).toBeVisible();
  await captureScreenshot(page, testInfo, "board-ticket-new-dialog");

  await dialog.getByLabel("Title").fill(title);
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.locator("[data-testid^='board-card-']").filter({ hasText: title }).click();

  const detail = page.getByRole("dialog", { name: title });
  await expect(detail).toBeVisible();
  for (const label of ["Owner", "Status", "Priority"]) {
    await expect(detail.getByLabel(label)).toBeInViewport({ ratio: 1 });
  }
  await captureScreenshot(page, testInfo, "board-ticket-edit-dialog");
});
