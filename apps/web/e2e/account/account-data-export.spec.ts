import { ACCOUNT_EXPORT_PAGE_PATH } from "@autobots/contracts";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, rpc, signup } from "../helpers/helpers";

test("exports the account shown on its own page after confirming identity", async ({
  page,
}, testInfo) => {
  const email = `account-export-${Date.now()}@autobots.test`;
  const password = "password12";
  await signup(page, email, password, "Export Reader");
  await completeOnboarding(page);

  const { url } = await rpc<{ url: string }>(page, "export/accountPage", undefined);
  expect(new URL(url).pathname).toBe(ACCOUNT_EXPORT_PAGE_PATH);
  await page.goto(url);
  await expect(page.getByText(`Signed in as ${email}`)).toBeVisible();
  await captureScreenshot(page, testInfo, "account-data-export");
  await page.getByRole("button", { name: "Export data" }).click();
  const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
  await confirm.getByLabel("Password", { exact: true }).fill(password);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    confirm.getByRole("button", { name: "Continue" }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^autobots-export-\d{4}-\d{2}-\d{2}\.zip$/);
  expect(await download.failure()).toBeNull();
});
