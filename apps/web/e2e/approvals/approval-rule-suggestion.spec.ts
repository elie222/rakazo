import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

test("a suggested approval rule shows the rule, applies only on a tap and reads Approved after", async ({
  page,
}, testInfo) => {
  await page.goto("/e2e/fixtures/approval-rule-suggestion.html");
  await expect(page.getByText("Always allow “Shell”?", { exact: true })).toBeVisible();
  await expect(page.getByText("Now: no rule; the approval mode decides")).toBeVisible();
  await expect(page.getByRole("button", { name: "Apply now", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Deny", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "More approval options" })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "approval-rule-suggestion");

  await page.goto("/e2e/fixtures/approval-rule-suggestion.html?answered");
  await expect(page.getByText("Approved", { exact: true })).toBeVisible();
  await expect(page.getByText("Allowed once", { exact: true })).toHaveCount(0);
});
