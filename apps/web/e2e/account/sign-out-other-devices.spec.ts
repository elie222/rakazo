import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  signup,
} from "../helpers/helpers";

test("signs out other devices and keeps this one", async ({ page, browser, baseURL }, testInfo) => {
  const email = `other-devices-${Date.now()}@example.test`;
  await page.emulateMedia({ colorScheme: "light" });
  await signup(page, email, "password12", "Other Devices");
  await completeOnboarding(page);

  const otherDevice = await browser.newContext({ baseURL });
  const signIn = await otherDevice.request.post("/api/auth/sign-in/email", {
    data: { email, password: "password12" },
    headers: { origin: new URL(baseURL!).origin },
  });
  expect(signIn.ok()).toBe(true);
  const other = await otherDevice.newPage();
  await other.goto("/app");
  await expect(other.getByTestId("user-menu-trigger")).toBeVisible();

  const settings = await openUserSettings(page);
  const signOut = settings.getByRole("button", { name: "Sign out", exact: true });
  await signOut.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "sign-out-other-devices-light");
  await page.emulateMedia({ colorScheme: "dark" });
  await captureScreenshot(page, testInfo, "sign-out-other-devices-dark");

  await signOut.click();
  const confirm = page.getByRole("alertdialog", { name: "Sign out other devices?" });
  await captureScreenshot(page, testInfo, "sign-out-other-devices-confirm-dark");
  await page.emulateMedia({ colorScheme: "light" });
  await captureScreenshot(page, testInfo, "sign-out-other-devices-confirm-light");

  // A refused request says so and leaves the confirmation open to try again.
  await page.route("**/api/auth/revoke-other-sessions", (route) => route.fulfill({ status: 502 }), {
    times: 1,
  });
  await confirm.getByRole("button", { name: "Sign out" }).click();
  await expect(confirm.getByRole("alert")).toHaveText("Could not continue");

  await confirm.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("Signed out other devices")).toBeVisible();
  await expect(confirm).toBeHidden();

  await other.reload();
  await expect(other).toHaveURL(/\/sign-(in|up)/);
  await page.reload();
  await expect(settings).toBeVisible();
  await otherDevice.close();
});
