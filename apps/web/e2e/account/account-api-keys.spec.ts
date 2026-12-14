import { API_KEYS_PAGE_PATH } from "@autobots/contracts";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, rpc, signup } from "../helpers/helpers";

test("opens API keys for the signed-in account from the identity handoff", async ({
  page,
}, testInfo) => {
  const email = `account-keys-${Date.now()}@autobots.test`;
  await signup(page, email, "password12", "Key Owner");
  await completeOnboarding(page);

  const { url } = await rpc<{ url: string }>(page, "apiKeys/settingsPage", undefined);
  expect(new URL(url).pathname).toBe(API_KEYS_PAGE_PATH);
  await page.goto(url);
  await expect(page.getByText(`Signed in as ${email}`)).toBeVisible();
  await page.getByRole("button", { name: "Create key" }).click();
  await expect(page.getByLabel("Key name")).toBeVisible();
  await captureScreenshot(page, testInfo, "account-api-keys");
});
