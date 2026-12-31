import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

const setupCapabilities = {
  passwordAuth: true,
  sso: null,
  passwordReset: false,
  resetUrl: null,
  registrationOpen: false,
  firstAccountSetup: true,
};

test.beforeEach(async ({ page }) => {
  await page.route("**/api/auth/get-session**", (route) => route.fulfill({ json: null }));
  await page.route("**/api/auth/capabilities", (route) =>
    route.fulfill({ json: setupCapabilities }),
  );
});

test("a fresh deployment explains where to get its first-account link", async ({
  page,
}, testInfo) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Set up Rakazo" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Get a setup link" })).toBeVisible();
  await expect(page.getByLabel("Email")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "first-account-locked");

  await page.goto("/sign-up#setup=example");
  await expect(page.getByLabel("Email")).toBeVisible();
  await expect(page.getByText("At least 12 characters")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create account" })).toBeVisible();
  await expect(page).toHaveURL(/\/sign-up$/);
  await captureScreenshot(page, testInfo, "first-account-form");
});

test("shows the password minimum when the server rejects a short password", async ({ page }) => {
  await page.route("**/api/auth/first-account", (route) =>
    route.fulfill({ status: 400, json: { code: "PASSWORD_TOO_SHORT", minLength: 12 } }),
  );
  await page.goto("/sign-up#setup=example");
  await page.getByLabel("Email").fill("setup@example.test");
  await page.getByLabel("Password", { exact: true }).fill("short-pass-1");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("alert")).toHaveText("Password must be at least 12 characters");
  await expect(page.getByRole("button", { name: "Create account" })).toBeVisible();
});

test("the setup link still works after refreshing the form", async ({ page }) => {
  await page.route("**/api/auth/first-account", (route) => route.fulfill({ status: 403 }));
  await page.goto("/sign-up#setup=example");
  await expect(page).toHaveURL(/\/sign-up$/);
  await page.reload();
  await page.getByLabel("Email").fill("setup@example.test");
  await page.getByLabel("Password", { exact: true }).fill("fake-owner-password-123");
  const [request] = await Promise.all([
    page.waitForRequest((request) => request.url().endsWith("/api/auth/first-account")),
    page.getByRole("button", { name: "Create account" }).click(),
  ]);
  expect(request.postDataJSON()).toMatchObject({ token: "example" });
});

test("a setup link stays private when loading sign-in options fails", async ({ page }) => {
  await page.route("**/api/auth/capabilities", (route) => route.fulfill({ status: 503 }), {
    times: 1,
  });
  await page.goto("/sign-up#setup=example");
  await expect(page.getByText("Could not load sign-in options")).toBeVisible();
  await expect(page).toHaveURL(/\/sign-up$/);

  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("button", { name: "Create account" })).toBeVisible();
});

test("a rejected setup link returns to the setup instructions", async ({ page }, testInfo) => {
  await page.route("**/api/auth/first-account", (route) => route.fulfill({ status: 403 }));
  await page.goto("/sign-up#setup=example");
  await page.getByLabel("Email").fill("setup@example.test");
  await page.getByLabel("Password", { exact: true }).fill("fake-owner-password-123");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("alert")).toHaveText("This setup link is invalid or expired.");
  await expect(page.getByRole("link", { name: "Get a setup link" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create account" })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "first-account-expired-link");

  await page.goto("/sign-up#setup=replacement");
  await expect(page.getByRole("button", { name: "Create account" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a failed automatic sign-in after setup lets the owner sign in again", async ({
  page,
}, testInfo) => {
  await page.route("**/api/auth/first-account", (route) => route.fulfill({ status: 204 }));
  await page.route("**/api/auth/sign-in/email", (route) => route.abort());
  await page.goto("/sign-up?next=%2Fintegrations%2Fsetup#setup=example");
  await page.getByLabel("Email").fill("setup@example.test");
  await page.getByLabel("Password", { exact: true }).fill("fake-owner-password-123");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(/\/sign-in\?next=%2Fintegrations%2Fsetup$/);
  await expect(page.getByRole("status")).toHaveText("Your account was created.");
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "first-account-sign-in-retry");
});

test("the setup form offers to correct a likely email typo before submitting", async ({
  page,
}, testInfo) => {
  await page.route("**/api/auth/first-account", (route) => route.fulfill({ status: 403 }));
  await page.goto("/sign-up#setup=example");
  await page.getByLabel("Email").fill("setup-example@gmial.com");
  await page.getByLabel("Password", { exact: true }).fill("fake-owner-password-123");
  await page.getByRole("button", { name: "Create account" }).click();

  const suggestion = page.getByRole("button", { name: "setup-example@gmail.com" });
  await expect(suggestion).toBeVisible();
  await captureScreenshot(page, testInfo, "first-account-email-typo");
  await suggestion.click();
  const [request] = await Promise.all([
    page.waitForRequest((request) => request.url().endsWith("/api/auth/first-account")),
    page.getByRole("button", { name: "Create account" }).click(),
  ]);
  expect(request.postDataJSON()).toMatchObject({ email: "setup-example@gmail.com" });
});

test("a setup form opened before another claim redirects to sign-in", async ({
  page,
}, testInfo) => {
  let setupComplete = false;
  await page.route("**/api/auth/capabilities", (route) =>
    setupComplete
      ? route.fulfill({
          json: { ...setupCapabilities, firstAccountSetup: false },
        })
      : route.fallback(),
  );
  await page.route("**/api/auth/first-account", (route) => {
    setupComplete = true;
    return route.fulfill({ status: 409 });
  });
  await page.goto("/sign-up#setup=example");
  await page.getByLabel("Email").fill("setup@example.test");
  await page.getByLabel("Password", { exact: true }).fill("fake-owner-password-123");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByRole("heading", { name: "Sign in to Rakazo" })).toBeVisible();
  await captureScreenshot(page, testInfo, "first-account-completed-sign-in");
});
