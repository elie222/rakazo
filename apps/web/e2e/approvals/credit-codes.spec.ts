import { expect, test } from "@playwright/test";
import { captureScreenshot, signup } from "../helpers/helpers";

test("an account owner redeems a credit code from a link", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `redeem-${stamp}@rakazo.test`, "password12", `Redeem ${stamp}`);
  const redeemed: unknown[] = [];
  await page.route("**/rpc/billing/redeemCreditCode", async (route) => {
    redeemed.push(route.request().postDataJSON().json);
    await route.fulfill({ json: { json: { creditCents: 1000 } } });
  });

  await page.goto("/redeem/GIFT-7QK2M9XA");
  await expect(page.getByLabel("Code")).toHaveValue("GIFT-7QK2M9XA");
  await captureScreenshot(page, testInfo, "redeem-credit-code");
  await page.getByRole("button", { name: "Redeem" }).click();
  await expect(page.getByRole("heading", { name: "$10 in credits added" })).toBeVisible();
  expect(redeemed).toEqual([{ code: "GIFT-7QK2M9XA" }]);
});

test("an unverified account is sent a code to verify its email before redeeming", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  const email = `redeem-verify-${stamp}@rakazo.test`;
  await signup(page, email, "password12", `Verify ${stamp}`);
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
  const sent: unknown[] = [];
  await page.route("**/api/auth/email-otp/send-verification-otp", async (route) => {
    sent.push(route.request().postDataJSON());
    await route.fulfill({ json: { success: true } });
  });

  await page.goto("/redeem/GIFT-7QK2M9XA");
  await page.getByRole("button", { name: "Redeem" }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  await expect(page.getByText(`Enter the code sent to ${email}`)).toBeVisible();
  expect(sent).toEqual([{ email, type: "sign-in" }]);
  await captureScreenshot(page, testInfo, "redeem-credit-code-verify");
});
