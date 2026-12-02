import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

test("an attached spreadsheet previews in a panel beside the chat", async ({ page }, testInfo) => {
  await signup(page, `office-preview-${Date.now()}@rakazo.test`, "password12", "Office Preview");
  await completeOnboarding(page);

  const name = "statement.xlsx";
  await page.locator('input[type="file"]').setInputFiles({
    name,
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: readFileSync(path.join(import.meta.dirname, "../fixtures", name)),
  });
  const composer = page.getByRole("combobox", { name: /Message/ });
  await expect(composer).toBeVisible();
  await composer.fill("Here is the current statement");
  await composer.press("Enter");

  const transcript = page.getByTestId("transcript");
  await expect(
    transcript.getByText("Here is the current statement", { exact: true }),
  ).toBeVisible();

  // The card in the transcript opens the file in the panel, not a dialog.
  const fileCard = transcript.getByRole("button", { name: `Preview ${name}` });
  await expect(fileCard).toBeVisible({ timeout: 30_000 });
  await fileCard.click();

  // The card keeps its own download button, so look inside the panel.
  const panel = page.getByTestId("side-panel");
  const heading = panel.getByRole("heading", { name, level: 2 });
  await expect(heading).toBeVisible();
  await expect(panel.getByRole("button", { name: `Download ${name}` })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Close preview" })).toBeVisible();
  await expect(panel.getByRole("table", { name: "Sheet" })).toBeVisible();
  await expect(panel.getByRole("tablist", { name: `Sheets in ${name}` })).toBeVisible();
  await expect(panel.getByRole("tab", { name: "Sheet", exact: true })).toBeVisible();
  // Beside the chat, so the transcript stays readable and nothing is modal.
  await expect(transcript).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "office-preview-panel");

  await page.keyboard.press("Escape");
  await expect(heading).toHaveCount(0);
  await expect(panel.getByRole("tablist", { name: `Sheets in ${name}` })).toHaveCount(0);
});
