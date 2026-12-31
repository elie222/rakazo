import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  signup,
} from "../helpers/helpers";

test("linked social accounts use a supported deletion confirmation method", async ({
  page,
}, testInfo) => {
  await signup(
    page,
    `social-confirmation-${Date.now()}@rakazo.test`,
    "password12",
    "Confirmation QA",
  );
  await completeOnboarding(page);
  await page.route("**/api/auth/account-security", (route) =>
    route.fulfill({
      json: {
        hasPassword: false,
        freshOidcAuth: false,
        ssoLinked: false,
        sso: null,
        emailDeletion: true,
        linkedProviderIds: ["google", "apple"],
        googleDeletion: true,
      },
    }),
  );
  const settings = await openUserSettings(page);
  await settings.getByTestId("delete-account").click();
  await expect(
    settings.getByRole("button", { name: "Send deletion code", exact: true }),
  ).toBeVisible();
  await expect(settings.getByRole("button", { name: "Sign in again", exact: true })).toHaveCount(0);
  await expect(
    settings.getByRole("button", { name: "Continue with Google", exact: true }),
  ).toBeVisible();
  await expect(
    settings.getByRole("button", { name: "Continue with Apple", exact: true }),
  ).toHaveCount(0);
  await captureScreenshot(page, testInfo, "social-account-deletion-confirmation");
  await page.route("**/api/auth/request-account-deletion", (route) =>
    route.fulfill({ json: { success: true } }),
  );
  await settings.getByRole("button", { name: "Send deletion code" }).click();
  await settings.getByLabel("Check your email for the deletion code").fill("012345");
  await expect(settings.getByRole("button", { name: "Delete account", exact: true })).toBeEnabled();
  await captureScreenshot(page, testInfo, "account-deletion-code");
});
