import type { SpaceNavigation } from "@autobots/contracts";
import { ACCOUNT_EXPORT_PAGE_PATH, ACCOUNT_IMPORT_PAGE_PATH } from "@autobots/contracts";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, rpc, signup } from "../helpers/helpers";

test("restores an account ZIP into the account shown on the import page", async ({
  page,
}, testInfo) => {
  const email = `account-import-${Date.now()}@autobots.test`;
  const password = "password12";
  await signup(page, email, password, "Backup Owner");
  await completeOnboarding(page);
  const name = "Backup Space";
  const original = await rpc<{ id: string }>(page, "spaces/create", { name });

  const { importUrl } = await rpc<{ importUrl: string }>(page, "export/accountPage", undefined);
  expect(new URL(importUrl).pathname).toBe(ACCOUNT_IMPORT_PAGE_PATH);
  await page.goto(ACCOUNT_EXPORT_PAGE_PATH);
  await page.getByRole("button", { name: "Export data" }).click();
  const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
  await confirm.getByLabel("Password", { exact: true }).fill(password);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    confirm.getByRole("button", { name: "Continue" }).click(),
  ]);

  const archive = testInfo.outputPath(download.suggestedFilename());
  await download.saveAs(archive);

  await page.goto(importUrl);
  await expect(page.getByText(`Signed in as ${email}`)).toBeVisible();
  await captureScreenshot(page, testInfo, "account-data-import");
  const [picker] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "Import data" }).click(),
  ]);
  await picker.setFiles(archive);
  await expect(page.getByText("Imported", { exact: true })).toBeVisible();

  const { spaces } = await rpc<SpaceNavigation>(page, "spaces/list", {});
  expect(spaces.filter((space) => space.name === name)).toHaveLength(2);
  expect(spaces).toContainEqual(expect.objectContaining({ id: original.id, name }));
});
