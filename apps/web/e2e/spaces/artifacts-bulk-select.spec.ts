// Runs in pull-request CI because artifacts-tab.spec.ts is nightly-only.
import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  rpc,
  signup,
} from "../helpers/helpers";

test("captures artifact selection and bulk delete confirmation", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await signup(page, `artifacts-bulk-select-${Date.now()}@rakazo.test`, "password12", "Artifacts");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/(?!artifacts(?:\/|$))[^/]+$/);
  const botId = activeBotId(page);

  const names = ["meeting-notes.md", "project-plan.md", "weekly-report.md"];
  for (const name of names) {
    await rpc(page, "artifacts/create", {
      botId,
      name,
      mimeType: "text/markdown",
      contentBase64: Buffer.from(`# ${name}`).toString("base64"),
    });
  }

  await page.goto("/app/artifacts");
  for (const name of names) {
    await expect(page.getByText(name, { exact: true })).toBeVisible();
  }

  await page.getByRole("button", { name: "Select", exact: true }).click();
  for (const name of names.slice(0, 2)) {
    await page.getByRole("checkbox", { name: `Select ${name}`, exact: true }).check();
  }
  const deleteSelected = page.getByRole("button", { name: "Delete (2)", exact: true });
  await expect(deleteSelected).toBeVisible();
  await captureScreenshot(page, testInfo, "artifacts-bulk-select");

  await deleteSelected.click();
  await expect(
    page.getByRole("alertdialog", { name: "Delete 2 artifacts?", exact: true }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "artifacts-bulk-delete-confirm");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toBeHidden();
  await page.reload();
  await expect(page.getByText("weekly-report.md", { exact: true })).toBeVisible();
  for (const name of names.slice(0, 2)) {
    await expect(page.getByText(name, { exact: true })).toHaveCount(0);
  }
});
