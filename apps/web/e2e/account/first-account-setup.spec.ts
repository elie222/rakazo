import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

test("a fresh deployment explains where to get its first-account link", async ({
  page,
}, testInfo) => {
  await page.route("**/api/auth/get-session**", (route) => route.fulfill({ json: null }));
  await page.route("**/api/auth/capabilities", (route) =>
    route.fulfill({
      json: {
        passwordAuth: true,
        sso: null,
        passwordReset: false,
        resetUrl: null,
        registrationOpen: false,
        firstAccountSetup: true,
      },
    }),
  );
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Set up Rakazo" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Get a setup link" })).toBeVisible();
  await expect(page.getByLabel("Email")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "first-account-locked");

  await page.goto("/sign-up#setup=example");
  await expect(page.getByLabel("Email")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create account" })).toBeVisible();
  await expect(page).toHaveURL(/\/sign-up$/);
  await captureScreenshot(page, testInfo, "first-account-form");
});
