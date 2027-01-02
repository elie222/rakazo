import type { Locator } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  signup,
} from "../helpers/helpers";

const rect = (locator: Locator) =>
  locator.evaluate((element) => element.getBoundingClientRect().toJSON());

test("shared controls follow a right-to-left app, and a sign-in code does not", async ({
  page,
}, testInfo) => {
  await signup(page, `rtl-controls-${Date.now()}@rakazo.test`, "password12", "Direction QA");
  await completeOnboarding(page);
  const settings = await openUserSettings(page);
  await settings.getByTestId("ui-locale-select").click();
  await page.getByRole("option", { name: "עברית", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");

  const search = page.getByRole("searchbox", { name: "חיפוש בהגדרות", exact: true });
  await expect(search).toBeVisible();
  const field = page.locator('[data-slot="input-group"]').filter({ has: search });
  const frame = await rect(field);
  const icon = await rect(field.locator("svg"));
  expect(frame.right - icon.right).toBeGreaterThanOrEqual(8);
  expect(icon.left).toBeGreaterThan(frame.x + frame.width / 2);
  await captureScreenshot(page, testInfo, "rtl-controls-search-he");

  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);
  await expect(page.getByTestId("bot-settings-trigger")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+/");
  const dialog = page.getByRole("dialog", { name: "קיצורי מקלדת" });
  await expect(dialog).toBeVisible();
  // The heading spans the dialog, so measure its words.
  const title = await dialog.getByRole("heading", { name: "קיצורי מקלדת" }).evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect().toJSON();
  });
  const close = await rect(dialog.getByRole("button", { name: "סגירה", exact: true }));
  expect(close.right).toBeLessThanOrEqual(title.left);
  await captureScreenshot(page, testInfo, "rtl-controls-dialog-he");

  // Redeeming from an unverified account asks for an emailed code.
  await page.route("**/rpc/billing/redeemCreditCode", (route) =>
    route.fulfill({
      status: 403,
      json: {
        json: {
          defined: false,
          code: "CREDIT_CODE_EMAIL_UNVERIFIED",
          status: 403,
          message: "Verify your email to redeem a code",
        },
      },
    }),
  );
  await page.route("**/api/auth/email-otp/send-verification-otp", (route) =>
    route.fulfill({ json: { success: true } }),
  );
  await page.goto("/redeem/GIFT-7QK2M9XA");
  await page.getByRole("button", { name: "מימוש", exact: true }).click();
  await page.getByRole("textbox", { name: "קוד", exact: true }).pressSequentially("123");
  const slots = page.locator('[data-slot="input-otp-slot"]');
  await expect(slots).toHaveText(["1", "2", "3", "", "", ""]);
  const lefts = await slots.evaluateAll((elements) =>
    elements.map((element) => element.getBoundingClientRect().left),
  );
  expect(lefts).toEqual([...lefts].sort((a, b) => a - b));
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await captureScreenshot(page, testInfo, "rtl-controls-code-he");
});
