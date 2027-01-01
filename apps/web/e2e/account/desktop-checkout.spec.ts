import { expect, test } from "@playwright/test";
import { captureScreenshot, signup } from "../helpers/helpers";
import { billingStatus, enableBilling } from "./billing-fixture";

test("desktop can reopen checkout and return from a signed-out browser", async ({
  page,
  browser,
}, testInfo) => {
  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  await page.route("**/rpc/me", (route) => enableBilling(route, "me", { needsSignupSurvey: true }));
  await page.route("**/rpc/bootstrap", (route) =>
    enableBilling(route, "bootstrap", { needsSignupSurvey: true }),
  );
  const status = billingStatus({ funding: null, byokPriceCents: 1500 });
  await page.route("**/rpc/billing/status", (route) => route.fulfill({ json: { json: status } }));
  await page.route("**/rpc/billing/refresh", (route) => route.fulfill({ json: { json: status } }));
  let sessions = 0;
  await page.route("**/rpc/billing/selectFunding", (route) => {
    sessions++;
    return route.fulfill({ json: { json: { url: "https://checkout.example/session" } } });
  });
  await page.addInitScript(() => {
    let first = true;
    Object.defineProperty(window, "rakazoDesktop", {
      value: {
        platform: "darwin",
        openCheckout: async () => {
          if (!first) return true;
          first = false;
          return false;
        },
      },
    });
  });
  await signup(page, `handoff-${Date.now()}@rakazo.test`, "password12", "Demo Customer");
  await expect(page.getByRole("heading", { name: "Meet your AI team" })).toBeVisible();
  await expect(page.getByTestId("billing-paywall")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "plan-intro-team");
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Set routines, stay in flow" })).toBeVisible();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Use your own AI or ours" })).toBeVisible();
  await page.getByRole("button", { name: "Get started", exact: true }).click();
  await expect(page.getByTestId("billing-paywall")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Start 7-day free trial", exact: true }).click();
  await expect(page.getByText("Couldn’t open your browser")).toBeVisible();
  await page.getByRole("button", { name: "Open checkout" }).click();
  await expect(page.getByText("Finish checkout in your browser")).toBeVisible();
  expect(sessions).toBe(1);
  await captureScreenshot(page, testInfo, "desktop-checkout");
  const tab = await browser.newPage();
  try {
    await tab.goto(new URL("/integrations/callback?checkout=success", page.url()).href);
    await expect(tab.getByRole("link", { name: "Open Rakazo" })).toHaveAttribute(
      "href",
      "rakazo://billing",
    );
    await captureScreenshot(tab, testInfo, "desktop-checkout-return");
  } finally {
    await tab.close();
  }
  Object.assign(status, {
    access: true,
    state: "trialing",
    funding: "byok",
    hasCustomer: true,
    trialAvailable: false,
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("button", { name: "Open checkout" })).toHaveCount(0);
});
