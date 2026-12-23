import type { Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { BillingStatus } from "@rakazo/contracts";
import {
  BYOK_TIERS,
  SANDBOX_SIZE_HOURLY_COST_MICROS,
  sandboxAllowanceHours,
} from "@rakazo/contracts";
import {
  captureScreenshot,
  completeOnboarding,
  openEmailSignIn,
  openUserSettings,
  rpc,
  signup,
} from "../helpers/helpers";

const price = { amount: 1200, currency: "usd", interval: "month", intervalCount: 1 } as const;

function billingStatus(overrides: Partial<BillingStatus>): BillingStatus {
  return {
    access: false,
    canManage: true,
    trialAvailable: true,
    trialDays: 7,
    state: "none",
    price,
    seats: 1,
    trialEndsAt: null,
    currentPeriodEndsAt: null,
    cancelAtPeriodEnd: false,
    hasCustomer: false,
    ...overrides,
  };
}

const tiers: NonNullable<BillingStatus["byokTiers"]> = [
  {
    tier: "standard",
    name: "Standard",
    monthlyPriceCents: 1500,
    annualPriceCents: 14400,
    computerSize: "standard",
    computerHours: 25,
  },
  {
    tier: "pro",
    name: "Pro",
    monthlyPriceCents: 4900,
    annualPriceCents: 46800,
    computerSize: "large",
    computerHours: 100,
  },
  {
    tier: "max",
    name: "Max",
    monthlyPriceCents: 9900,
    annualPriceCents: 94800,
    computerSize: "xlarge",
    computerHours: 200,
  },
  {
    tier: "ultra",
    name: "Ultra",
    monthlyPriceCents: 19900,
    annualPriceCents: 190800,
    computerSize: "xlarge",
    computerHours: 600,
  },
];

async function enableBilling(
  route: Route,
  path: "me" | "bootstrap",
  account: Record<string, unknown> = {},
) {
  const response = await route.fetch();
  const body = (await response.json()) as { json?: Record<string, unknown> };
  const me = path === "me" ? body.json : (body.json?.me as Record<string, unknown> | undefined);
  if (me) Object.assign(me, { billingEnabled: true }, account);
  await route.fulfill({ response, json: body });
}

test("an own-key trial can start a bot with starter credits", async ({ page }, testInfo) => {
  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  const account = { needsModel: false, starterCredits: true, needsSignupSurvey: false };
  await page.route("**/rpc/me", (route) => enableBilling(route, "me", account));
  await page.route("**/rpc/bootstrap", (route) => enableBilling(route, "bootstrap", account));
  const status = billingStatus({
    access: true,
    state: "trialing",
    funding: "byok",
    balanceUsd: 2,
    trialAvailable: false,
    hasCustomer: true,
    creditPurchasesEnabled: true,
    byokPriceCents: 1500,
  });
  await page.route("**/rpc/billing/status", (route) => route.fulfill({ json: { json: status } }));
  await signup(page, `starter-${Date.now()}@rakazo.test`, "password12", "Starter");
  await page.getByRole("button", { name: "Rakazo credits", exact: true }).click();
  await captureScreenshot(page, testInfo, "onboarding-starter-credits");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page).toHaveURL(/\/app\//, { timeout: 20_000 });
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("an own-key trial can choose monthly credits after using its starter balance", async ({
  page,
}, testInfo) => {
  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  const account = { needsModel: true, needsSignupSurvey: false };
  await page.route("**/rpc/me", (route) => enableBilling(route, "me", account));
  await page.route("**/rpc/bootstrap", (route) => enableBilling(route, "bootstrap", account));
  const status = billingStatus({
    access: true,
    state: "trialing",
    funding: "byok",
    balanceUsd: 0,
    trialAvailable: false,
    hasCustomer: true,
    creditPurchasesEnabled: true,
    byokPriceCents: 1500,
  });
  await page.route("**/rpc/billing/status", (route) => route.fulfill({ json: { json: status } }));
  await page.route("**/rpc/billing/selectFunding", (route) =>
    route.fulfill({ json: { json: { ok: true } } }),
  );
  await page.route("**/rpc/billing/purchaseCredits", async (route) => {
    expect(route.request().postDataJSON().json).toEqual({ amountCents: 5000, monthly: true });
    // Another tab changes the shared selection while this tab waits for the checkout URL.
    await page.evaluate(() => localStorage.setItem("rakazo:space-id", "another-space"));
    await route.fulfill({ json: { json: { url: new URL("/checkout-test", page.url()).href } } });
  });
  await page.route("**/checkout-test", (route) => route.fulfill({ body: "Checkout" }));
  await signup(page, `credits-${Date.now()}@rakazo.test`, "password12", "Credits");
  const credits = page.getByRole("button", { name: "Rakazo credits", exact: true });
  await expect(credits).toBeVisible({ timeout: 20_000 });
  await captureScreenshot(page, testInfo, "onboarding-provider-choices");
  await credits.click();
  await expect(page.getByRole("combobox", { name: "Model", exact: true })).toHaveCount(0);
  await expect(page.getByLabel(/API key/)).toHaveCount(0);
  const plan = page.getByRole("combobox", { name: "Monthly plan" });
  await expect(plan).toBeVisible();
  await captureScreenshot(page, testInfo, "onboarding-rakazo-credits");
  await plan.click();
  await page.getByRole("option", { name: /\$50 \/ month/ }).click();
  await page.getByRole("button", { name: "Subscribe", exact: true }).click();
  await expect(page).toHaveURL(/\/checkout-test$/);
});

test("choose your own key or monthly credits, then add a one-time top-up", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `credit-choice-${stamp}@rakazo.test`, "password12", "Demo Customer");
  await completeOnboarding(page);
  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  await page.route("**/rpc/me", (route) => enableBilling(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => enableBilling(route, "bootstrap"));
  let status = billingStatus({
    creditPurchasesEnabled: true,
    byokPriceCents: 1500,
    byokAnnualPriceCents: 14400,
    byokTiers: tiers,
    funding: null,
    balanceUsd: 0,
    monthlyAmountCents: null,
  });
  await page.route("**/rpc/billing/status", (route) => route.fulfill({ json: { json: status } }));
  await page.reload();
  await expect(page.getByRole("heading", { name: "Choose how to use Rakazo" })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Plan", exact: true })).toContainText(
    "$12 / month",
  );
  await expect(
    page.getByText("Works with your ChatGPT or Claude plan.", { exact: true }),
  ).toBeVisible();
  // Only the own-key plan has a trial; credits are resold at cost.
  await expect(
    page.getByRole("button", { name: "Start 7-day free trial", exact: true }),
  ).toBeVisible();
  const planSelect = page.getByRole("combobox", { name: "Monthly plan" });
  await expect(planSelect).toHaveCSS("height", "48px");
  await expect(planSelect).toContainText("$20 / month");
  await planSelect.click();
  const options = page.locator('[data-slot="select-content"]');
  await expect
    .poll(async () => {
      const [trigger, menu] = await Promise.all([planSelect.boundingBox(), options.boundingBox()]);
      return trigger && menu ? Math.abs(trigger.width - menu.width) : 999;
    })
    .toBeLessThanOrEqual(2);
  const triggerBox = await planSelect.boundingBox();
  const optionsBox = await options.boundingBox();
  expect(optionsBox!.y).toBeGreaterThanOrEqual(triggerBox!.y + triggerBox!.height);
  await expect(page.getByRole("option", { name: "$50 / month 2.5× usage" })).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-credit-options");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: "AI included", exact: true })).toBeVisible();
  await expect(
    page.getByText("No API key needed. AI usage included.", { exact: true }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-credit-choice");
  const desktop = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 1400 });
  await expect(page.getByRole("heading", { name: "AI included", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-plan-choice-phone");
  await page.setViewportSize(desktop);
  // Leaving before choosing a plan: log out or delete the account, without reaching settings.
  await page.getByRole("button", { name: "Account", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Log out" })).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-account-menu");
  // A log out the server rejects reports the log-out failure, not a billing error.
  await page.route("**/api/auth/sign-out", (route) => route.fulfill({ status: 500, body: "" }), {
    times: 1,
  });
  await page.getByRole("menuitem", { name: "Log out" }).click();
  await expect(page.getByText("Could not log out. Try again.", { exact: true })).toBeVisible();
  await page.unroute("**/api/auth/sign-out");
  // The failed log out reloaded the page; reopen the menu to reach deletion.
  await page.getByRole("button", { name: "Account", exact: true }).click();
  await page.getByRole("menuitem", { name: "Delete account" }).click();
  const deletion = page.getByRole("dialog", { name: "Delete account" });
  await expect(deletion.getByLabel("Current password")).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-delete-account");
  await page.keyboard.press("Escape");
  await expect(deletion).toHaveCount(0);
  let purchase: { amountCents: number; monthly: boolean } | undefined;
  await page.route("**/rpc/billing/purchaseCredits", async (route) => {
    purchase = route.request().postDataJSON().json;
    status = billingStatus({
      access: true,
      creditPurchasesEnabled: true,
      funding: "credits",
      balanceUsd: 12.4,
      monthlyAmountCents: 2000,
      planUsage: { usedPercent: 38, resetsAt: "2030-02-15T12:00:00.000Z", extraUsd: 5 },
      state: "active",
      hasCustomer: true,
      price: { ...price, amount: 2000 },
      computerHoursLeft: 13,
    });
    await route.fulfill({ json: { json: { url: new URL("/app", page.url()).href } } });
  });
  await page.getByRole("button", { name: "Subscribe to AI included", exact: true }).click();
  await expect(page.getByText("Chief").first()).toBeVisible();
  expect(purchase).toEqual({ amountCents: 2000, monthly: true });
  const settings = await openUserSettings(page, "billing");
  await expect(
    settings.getByText("38% of this month's usage used", { exact: true }).first(),
  ).toBeVisible();
  await expect(settings.getByText("$12.40", { exact: true })).toHaveCount(0);
  await expect(settings.getByText("Computer hours left", { exact: true })).toBeVisible();
  await expect(settings.getByText("13", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-credit-balance");
  await page.route("**/rpc/billing/computerUsage", (route) =>
    route.fulfill({
      json: {
        json: {
          computers: [
            { id: "team", scope: "team", botName: null, hours: 8 },
            { id: "private", scope: "dedicated", botName: "Research bot", hours: 3.5 },
          ],
          otherHours: 0,
        },
      },
    }),
  );
  await expect(settings.getByText("Research bot", { exact: true })).toBeHidden();
  await settings.getByRole("button", { name: "Hours by computer" }).click();
  await expect(settings.getByText("Research bot", { exact: true })).toBeVisible();
  await expect(settings.getByText("3.5 hr", { exact: true })).toBeInViewport({ ratio: 1 });
  await captureScreenshot(page, testInfo, "billing-hours-by-computer");
  await settings.getByRole("button", { name: "Hours by computer" }).click();
  await settings.getByRole("button", { name: "Add extra usage", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add extra usage" });
  await expect(dialog.getByRole("combobox", { name: "Amount" })).toHaveCSS("height", "48px");
  await dialog.getByRole("combobox", { name: "Amount" }).click();
  await page.getByRole("option", { name: "$50", exact: true }).click();
  await captureScreenshot(page, testInfo, "billing-add-credits");
  await Promise.all([
    page.waitForEvent("load"),
    dialog.getByRole("button", { name: "Continue to checkout" }).click(),
  ]);
  await expect(page.getByText("Chief").first()).toBeVisible();
  expect(purchase).toEqual({ amountCents: 5000, monthly: false });
  const usage = await openUserSettings(page, "usage");
  await expect(usage.getByTestId("included-usage")).toContainText("38% of this month's usage used");
  await expect(usage.getByTestId("included-usage")).toContainText("$5.00 extra usage left");
  await captureScreenshot(page, testInfo, "plan-usage-meter");

  status = billingStatus({
    creditPurchasesEnabled: true,
    funding: null,
    balanceUsd: 0,
    monthlyAmountCents: null,
  });
  await page.reload();
  await page.route("**/rpc/billing/selectFunding", async (route) => {
    status = billingStatus({
      access: true,
      creditPurchasesEnabled: true,
      funding: "byok",
      balanceUsd: 0,
      monthlyAmountCents: null,
    });
    await route.fulfill({ json: { json: { ok: true } } });
  });
  await page.getByRole("button", { name: "Connect my own", exact: true }).click();
  await expect(page.getByText("Chief").first()).toBeVisible();

  status = billingStatus({
    access: true,
    trialAvailable: false,
    creditPurchasesEnabled: true,
    byokPriceCents: 1000,
    byokFreeUntil: "2030-01-15T12:00:00.000Z",
    funding: "byok",
    balanceUsd: 0,
    monthlyAmountCents: null,
  });
  await page.reload();
  await expect(page.getByText("Chief").first()).toBeVisible();
  await expect(page.getByText("Free plan ends Jan 15, 2030")).toHaveCount(0);

  await page.goto("/app?plans");
  // The bare route redirects to the first chat and keeps the link's `plans` param.
  await expect(page).toHaveURL(/\/app\/[^/?]+\?plans$/);
  const plans = page.getByRole("dialog", { name: "Choose how to use Rakazo" });
  await expect(plans).toBeVisible();
  await expect(plans.getByText("$10 / month", { exact: true })).toBeVisible();
  await expect(
    plans.getByRole("button", { name: "Subscribe with your own AI", exact: true }),
  ).toBeVisible();
  await expect(plans.getByRole("button", { name: "Account", exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "billing-upgrade-plans");
  await page.keyboard.press("Escape");
  await expect(plans).toHaveCount(0);
  await expect(page).not.toHaveURL(/[?&]plans/);
  await expect(page.getByText("Chief").first()).toBeVisible();

  await page.goto("/app?plans");
  await expect(page).toHaveURL(/\/app\/[^/?]+\?plans$/);
  await expect(plans).toBeVisible();
  let selectedFunding = false;
  await page.route("**/rpc/billing/selectFunding", async (route) => {
    selectedFunding = true;
    await route.fulfill({ json: { json: { ok: true } } });
  });
  await page.route("**/rpc/billing/checkout", (route) =>
    route.fulfill({ json: { json: { url: new URL("/app?paid", page.url()).href } } }),
  );
  await Promise.all([
    page.waitForURL(/[?&]paid/),
    plans.getByRole("button", { name: "Subscribe with your own AI", exact: true }).click(),
  ]);
  expect(selectedFunding).toBe(false);
  await page.unroute("**/rpc/billing/selectFunding");
  await expect(page.getByText("Chief").first()).toBeVisible();
  const freePlan = await openUserSettings(page, "billing");
  await expect(
    freePlan.getByText("Using your API key. Free plan ends Jan 15, 2030.", { exact: true }),
  ).toBeVisible();
  await expect(
    freePlan.getByRole("button", { name: "Subscribe for $10 / month", exact: true }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-free-plan-ends");
  await page.keyboard.press("Escape");

  status = billingStatus({
    access: true,
    creditPurchasesEnabled: true,
    funding: "byok",
    balanceUsd: 12,
    monthlyAmountCents: null,
  });
  await page.reload();
  const existingCredits = await openUserSettings(page, "billing");
  await page.route("**/rpc/billing/selectFunding", async (route) => {
    expect(route.request().postDataJSON().json).toEqual({ funding: "credits", surface: "web" });
    status = { ...status, funding: "credits" };
    await route.fulfill({ json: { json: { ok: true } } });
  });
  await captureScreenshot(page, testInfo, "billing-use-existing-credits");
  // Switching reloads the page; the URL keeps Billing open to show the result.
  await existingCredits.getByRole("button", { name: "Use Rakazo credits", exact: true }).click();
  const reactivated = page.getByTestId("user-settings");
  await expect(reactivated).toHaveAttribute("data-settings-section", "billing");
  await expect(reactivated.getByText("$12.00", { exact: true })).toBeVisible();
  await expect(
    reactivated.getByRole("button", { name: "Use Rakazo credits", exact: true }),
  ).toHaveCount(0);
  expect(purchase).toEqual({ amountCents: 5000, monthly: false });
});

test("only the owner can open billing from a canceled plan", async ({ page }, testInfo) => {
  await signup(page, `billing-portal-${Date.now()}@rakazo.test`, "password12", "Test Owner");
  await completeOnboarding(page);
  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  await page.route("**/rpc/me", (route) => enableBilling(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => enableBilling(route, "bootstrap"));
  const status = billingStatus({
    state: "canceled",
    funding: "byok",
    hasCustomer: true,
    byokPriceCents: 1000,
    trialAvailable: false,
    creditPurchasesEnabled: true,
  });
  await page.route("**/rpc/billing/status", (route) => route.fulfill({ json: { json: status } }));
  await page.route("**/rpc/billing/portal", (route) =>
    route.fulfill({ json: { json: { url: new URL("/app?portal-return", page.url()).href } } }),
  );
  await page.reload();

  const plans = page.getByRole("heading", { name: "Choose how to use Rakazo" });
  const manage = page.getByRole("button", { name: "Manage billing", exact: true });
  await expect(plans).toBeVisible();
  await expect(manage).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-paywall-manage-billing");
  const [portalResponse] = await Promise.all([
    page.waitForResponse("**/rpc/billing/portal"),
    manage.click(),
  ]);
  expect(portalResponse.ok()).toBe(true);
  await expect(page).toHaveURL(/\?portal-return$/);

  status.canManage = false;
  await page.reload();
  await expect(plans).toBeVisible();
  await expect(manage).toHaveCount(0);
});

test("delete an unpaid organization from the plan choice", async ({ page }, testInfo) => {
  await signup(page, `org-paywall-${Date.now()}@rakazo.test`, "password12", "Demo Customer");
  await completeOnboarding(page);
  const work = await rpc<{ id: string; defaultSpaceId: string }>(page, "organizations/create", {
    name: "Work",
  });
  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  await page.route("**/rpc/me", (route) => enableBilling(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => enableBilling(route, "bootstrap"));
  // Only the new organization is unpaid.
  await page.route("**/rpc/billing/status", async (route) => {
    const unpaid = route.request().headers()["x-rakazo-space-id"] === work.defaultSpaceId;
    await route.fulfill({
      json: { json: billingStatus(unpaid ? {} : { access: true, state: "active" }) },
    });
  });
  await page.evaluate(
    (spaceId) => window.localStorage.setItem("rakazo:space-id", spaceId),
    work.defaultSpaceId,
  );
  await page.reload();
  await expect(page.getByTestId("billing-paywall")).toBeVisible();

  await page.getByRole("button", { name: "Account", exact: true }).click();
  await page.getByRole("menuitem", { name: "Delete organization" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete Work?" });
  await confirm.getByLabel("Type Work to confirm").fill("Work");
  await captureScreenshot(page, testInfo, "billing-delete-organization");
  await confirm.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByText("Chief").first()).toBeVisible();
  const { organizations } = await rpc<{ organizations: Array<{ name: string }> }>(
    page,
    "organizations/list",
    {},
  );
  expect(organizations.map((organization) => organization.name)).toEqual(["Personal"]);
});

test("start a bigger own-key plan billed yearly", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `byok-yearly-${stamp}@rakazo.test`, "password12", "Demo Customer");
  await completeOnboarding(page);
  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  await page.route("**/rpc/me", (route) => enableBilling(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => enableBilling(route, "bootstrap"));
  const status = billingStatus({
    creditPurchasesEnabled: true,
    byokPriceCents: 1500,
    byokAnnualPriceCents: 14400,
    byokTiers: tiers,
    funding: null,
    balanceUsd: 0,
    monthlyAmountCents: null,
  });
  await page.route("**/rpc/billing/status", (route) => route.fulfill({ json: { json: status } }));
  await page.reload();
  const period = page.getByRole("group", { name: "Billing period" });
  const plan = page.getByRole("combobox", { name: "Plan", exact: true });
  // Billed yearly unless changed, priced per month.
  await expect(plan).toContainText("$12 / month");
  await expect(period.getByText("−20%", { exact: true })).toBeVisible();
  await period.getByRole("button", { name: "Monthly" }).click();
  await expect(plan).toContainText("$15 / month");
  await period.getByRole("button", { name: /Yearly/ }).click();
  // Both plan cards' selects sit on the same line at the same height.
  const [planBox, creditsBox] = await Promise.all([
    plan.boundingBox(),
    page.getByRole("combobox", { name: "Monthly plan" }).boundingBox(),
  ]);
  expect(planBox?.y).toBe(creditsBox?.y);
  expect(planBox?.height).toBe(creditsBox?.height);
  await plan.click();
  await page.getByRole("option", { name: /^Pro/ }).click();
  await expect(plan).toContainText("$39 / month");
  await captureScreenshot(page, testInfo, "billing-byok-yearly");
  let selected: unknown;
  await page.route("**/rpc/billing/selectFunding", async (route) => {
    selected = route.request().postDataJSON().json;
    await route.fulfill({ json: { json: { url: new URL("/app?paid", page.url()).href } } });
  });
  await Promise.all([
    page.waitForURL(/[?&]paid/),
    page.getByRole("button", { name: "Start 7-day free trial", exact: true }).click(),
  ]);
  // The checkout is mocked, so the paywall returns; waiting lets the reload's requests settle.
  await expect(page.getByRole("heading", { name: "Choose how to use Rakazo" })).toBeVisible();
  expect(selected).toEqual({ funding: "byok", interval: "year", tier: "pro" });
});

test("desktop can reopen checkout and return from a signed-out browser", async ({
  page,
  browser,
}, testInfo) => {
  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  await page.route("**/rpc/me", (route) => enableBilling(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => enableBilling(route, "bootstrap"));
  const status = billingStatus({ funding: null, byokPriceCents: 1500 });
  await page.route("**/rpc/billing/status", (route) => route.fulfill({ json: { json: status } }));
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
});

test("start a trial with the tier and billing period chosen before sign-up", async ({
  page,
}, testInfo) => {
  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  await page.route("**/rpc/me", (route) => enableBilling(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => enableBilling(route, "bootstrap"));
  const status = billingStatus({
    funding: null,
    byokPriceCents: 1500,
    byokAnnualPriceCents: 14400,
    byokTiers: tiers,
  });
  await page.route("**/rpc/billing/status", (route) => route.fulfill({ json: { json: status } }));
  await page.route("**/rpc/billing/selectFunding", (route) =>
    route.fulfill({ json: { json: { url: new URL("/app?paid", page.url()).href } } }),
  );

  await page.goto("/app?plans=pro&interval=month");
  await openEmailSignIn(page);
  await page.getByPlaceholder("Your name").fill("Demo Customer");
  await page.getByPlaceholder("Your email address").fill(`pricing-trial-${Date.now()}@rakazo.test`);
  await page.getByPlaceholder("Password").fill("password12");
  await page.getByRole("button", { name: "Create account" }).click();

  const plan = page.getByRole("combobox", { name: "Plan", exact: true });
  await expect(plan).toContainText("Pro");
  await expect(plan).toContainText("$49 / month");
  await captureScreenshot(page, testInfo, "billing-pricing-trial-selection");
  const [checkout] = await Promise.all([
    page.waitForRequest("**/rpc/billing/selectFunding"),
    page.getByRole("button", { name: "Start 7-day free trial", exact: true }).click(),
  ]);
  expect(checkout.postDataJSON().json).toEqual({ funding: "byok", interval: "month", tier: "pro" });
});

test("an early user whose free period ended can still self-host", async ({ page }, testInfo) => {
  await signup(page, `free-ended-${Date.now()}@rakazo.test`, "password12", "Demo Customer");
  await completeOnboarding(page);
  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  await page.route("**/rpc/me", (route) => enableBilling(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => enableBilling(route, "bootstrap"));
  const status = billingStatus({
    creditPurchasesEnabled: true,
    byokPriceCents: 1500,
    byokAnnualPriceCents: 14400,
    funding: "byok",
    balanceUsd: 0,
    monthlyAmountCents: null,
    trialAvailable: false,
    freePeriodEnded: true,
  });
  await page.route("**/rpc/billing/status", (route) => route.fulfill({ json: { json: status } }));
  await page.reload();
  await expect(page.getByRole("link", { name: "self-host" })).toHaveAttribute(
    "href",
    "https://rakazo.com/docs/self-host",
  );
  await captureScreenshot(page, testInfo, "billing-free-period-ended");
});

test("end an own-key trial early to get full computer hours", async ({ page }, testInfo) => {
  await signup(page, `trial-end-${Date.now()}@rakazo.test`, "password12", "Demo Customer");
  await completeOnboarding(page);
  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  await page.route("**/rpc/me", (route) => enableBilling(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => enableBilling(route, "bootstrap"));
  const trial = billingStatus({
    access: true,
    trialAvailable: false,
    creditPurchasesEnabled: true,
    byokPriceCents: 1000,
    funding: "byok",
    balanceUsd: 0,
    monthlyAmountCents: null,
    state: "trialing",
    trialEndsAt: "2030-01-15T12:00:00.000Z",
    currentPeriodEndsAt: "2030-01-15T12:00:00.000Z",
    hasCustomer: true,
    computerHoursLeft: 4,
  });
  await page.route("**/rpc/billing/status", (route) => route.fulfill({ json: { json: trial } }));
  let ended = false;
  await page.route("**/rpc/billing/endTrial", async (route) => {
    ended = true;
    await route.fulfill({
      json: { json: { ...trial, state: "active", trialEndsAt: null, computerHoursLeft: 25 } },
    });
  });
  await page.reload();
  const settings = await openUserSettings(page, "billing");
  await expect(
    settings.getByText("Trials get fewer hours to prevent abuse.", { exact: true }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-trial-computer-hours");
  await settings.getByRole("button", { name: "Start plan now", exact: true }).click();
  const confirm = page.getByRole("alertdialog", { name: "Start your plan now?" });
  await expect(confirm.getByText(/charged \$10(\.00)? today/)).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-end-trial-confirm");
  await confirm.getByRole("button", { name: "Start plan", exact: true }).click();
  await expect.poll(() => ended).toBe(true);
});

test("a cancelled yearly trial renews on a monthly plan", async ({ page }, testInfo) => {
  await signup(page, `trial-cancelled-${Date.now()}@rakazo.test`, "password12", "Demo Customer");
  await completeOnboarding(page);
  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  await page.route("**/rpc/me", (route) => enableBilling(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => enableBilling(route, "bootstrap"));
  let trial = billingStatus({
    access: true,
    trialAvailable: false,
    creditPurchasesEnabled: true,
    byokPriceCents: 14400,
    byokInterval: "year",
    byokAnnualPriceCents: 14400,
    byokTier: "standard",
    byokTiers: tiers.map((offer) => ({
      ...offer,
      computerSizeChoice: true,
      computerHours: sandboxAllowanceHours(
        BYOK_TIERS[offer.tier].computerAllowanceCents,
        SANDBOX_SIZE_HOURLY_COST_MICROS.standard,
      ),
    })),
    funding: "byok",
    balanceUsd: 0,
    monthlyAmountCents: null,
    state: "trialing",
    cancelAtPeriodEnd: true,
    trialEndsAt: "2030-01-15T12:00:00.000Z",
    currentPeriodEndsAt: "2030-01-15T12:00:00.000Z",
    hasCustomer: true,
    computerHoursLeft: 0,
  });
  await page.route("**/rpc/billing/status", (route) => route.fulfill({ json: { json: trial } }));
  let renewedOn: unknown = null;
  await page.route("**/rpc/billing/renewTrial", async (route) => {
    renewedOn = route.request().postDataJSON()?.json;
    trial = { ...trial, byokPriceCents: 1500, byokInterval: "month", cancelAtPeriodEnd: false };
    await route.fulfill({ json: { json: trial } });
  });
  await page.reload();
  const settings = await openUserSettings(page, "billing");
  await expect(
    settings.getByText("Cancelled trials have no computer hours.", { exact: true }),
  ).toBeVisible();
  await expect(settings.getByRole("button", { name: "Start plan now" })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "billing-cancelled-trial-computer-hours");
  await expect(settings.getByRole("button", { name: "Renew for $144 / year" })).toBeVisible();
  await settings
    .getByRole("group", { name: "Billing period" })
    .getByRole("button", { name: "Monthly" })
    .click();
  await captureScreenshot(page, testInfo, "billing-cancelled-trial-renew-monthly");
  await settings.getByRole("button", { name: "Renew for $15 / month", exact: true }).click();
  await expect.poll(() => renewedOn).toEqual({ tier: "standard", interval: "month" });
  await expect(settings.getByTestId("own-key-plan").getByText("$15 / month")).toBeVisible();
});

test("switch a monthly own-key plan to yearly", async ({ page }, testInfo) => {
  await signup(page, `byok-switch-${Date.now()}@rakazo.test`, "password12", "Demo Customer");
  await completeOnboarding(page);
  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  await page.route("**/rpc/me", (route) => enableBilling(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => enableBilling(route, "bootstrap"));
  let status = billingStatus({
    access: true,
    trialAvailable: false,
    creditPurchasesEnabled: true,
    byokPriceCents: 1500,
    byokInterval: "month",
    byokAnnualPriceCents: 14400,
    funding: "byok",
    balanceUsd: 0,
    monthlyAmountCents: null,
    state: "active",
    currentPeriodEndsAt: "2030-01-15T12:00:00.000Z",
    hasCustomer: true,
  });
  await page.route("**/rpc/billing/status", (route) => route.fulfill({ json: { json: status } }));
  let switched = false;
  await page.route("**/rpc/billing/switchToYearly", async (route) => {
    switched = true;
    status = { ...status, byokPriceCents: 14400, byokInterval: "year" };
    await route.fulfill({ json: { json: status } });
  });
  await page.reload();
  const settings = await openUserSettings(page, "billing");
  const plan = settings.getByTestId("own-key-plan");
  await expect(plan.getByText("$15 / month", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-own-key-monthly");
  await plan.getByRole("button", { name: /Switch to yearly/ }).click();
  const confirm = page.getByRole("alertdialog", { name: "Switch to yearly?" });
  await expect(confirm.getByText(/charged \$144 today/)).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-switch-to-yearly");
  await confirm.getByRole("button", { name: "Switch", exact: true }).click();
  await expect.poll(() => switched).toBe(true);
  await expect(plan.getByText("$144 / year", { exact: true })).toBeVisible();
  await expect(plan.getByRole("button", { name: /Switch to yearly/ })).toHaveCount(0);
});

test("move an own-key plan to a bigger tier", async ({ page }, testInfo) => {
  await signup(page, `byok-tier-${Date.now()}@rakazo.test`, "password12", "Demo Customer");
  await completeOnboarding(page);
  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  await page.route("**/rpc/me", (route) => enableBilling(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => enableBilling(route, "bootstrap"));
  let status = billingStatus({
    access: true,
    trialAvailable: false,
    creditPurchasesEnabled: true,
    byokPriceCents: 1500,
    byokInterval: "month",
    byokAnnualPriceCents: 14400,
    byokTier: "standard",
    byokTiers: tiers.map((offer) => ({
      ...offer,
      computerSizeChoice: true,
      computerHours: sandboxAllowanceHours(
        BYOK_TIERS[offer.tier].computerAllowanceCents,
        SANDBOX_SIZE_HOURLY_COST_MICROS.standard,
      ),
    })),
    standardComputerHours: true,
    funding: "byok",
    balanceUsd: 0,
    monthlyAmountCents: null,
    state: "active",
    currentPeriodEndsAt: "2030-01-15T12:00:00.000Z",
    hasCustomer: true,
  });
  await page.route("**/rpc/billing/status", (route) => route.fulfill({ json: { json: status } }));
  let changedTo: unknown = null;
  await page.route("**/rpc/billing/changeTier", async (route) => {
    changedTo = route.request().postDataJSON()?.json?.tier;
    status = {
      ...status,
      byokPriceCents: 19900,
      byokAnnualPriceCents: 190800,
      byokTier: "ultra",
      computerHoursLeft: 2400,
    };
    await route.fulfill({ json: { json: status } });
  });
  await page.route("**/rpc/billing/switchToYearly", async (route) => {
    status = { ...status, byokPriceCents: 190800, byokInterval: "year" };
    await route.fulfill({ json: { json: status } });
  });
  await page.reload();
  const settings = await openUserSettings(page, "billing");
  const plan = settings.getByTestId("own-key-plan");
  await expect(
    plan.getByText("Up to 4 vCPU and 8 GB, 150 Standard computer hours a month"),
  ).toBeVisible();
  await plan.getByRole("combobox", { name: "Plan", exact: true }).click();
  await expect(page.getByRole("option", { name: /^Max\s*\$99 \/ month/ })).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-own-key-tiers");
  await page.getByRole("option", { name: /^Ultra\s*\$199 \/ month/ }).click();
  const confirm = page.getByRole("alertdialog", { name: "Switch to Ultra?" });
  await expect(
    confirm.getByText("Your card is charged the prorated difference today."),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-own-key-tier-confirm");
  await confirm.getByRole("button", { name: "Switch", exact: true }).click();
  await expect.poll(() => changedTo).toBe("ultra");
  await expect(plan.getByText("$199 / month", { exact: true })).toBeVisible();
  const ultraComputer = "Up to 16 vCPU and 32 GB, 2400 Standard computer hours a month";
  await expect(plan.getByText(ultraComputer)).toBeVisible();
  await plan.getByRole("button", { name: /Switch to yearly.*20%/ }).click();
  const yearly = page.getByRole("alertdialog", { name: "Switch to yearly?" });
  await expect(yearly.getByText(/charged \$1,908 today/)).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-ultra-switch-to-yearly");
  await yearly.getByRole("button", { name: "Switch", exact: true }).click();
  await expect(plan.getByText("$1,908 / year", { exact: true })).toBeVisible();
  await plan.getByRole("combobox", { name: "Plan", exact: true }).click();
  const ultra = page.getByRole("option", { name: /^Ultra\s*\$1,908 \/ year/ });
  await expect(
    ultra.getByText("2,400 bot computer hours/month at Standard size · Up to Extra large"),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-own-key-tiers-yearly");
});

test("computers settings set the account's computer size, and a Space can set its own", async ({
  page,
}, testInfo) => {
  await signup(page, `computer-size-${Date.now()}@rakazo.test`, "password12", "Demo Customer");
  await completeOnboarding(page);
  await rpc(page, "spaces/create", { name: "Work" });
  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  await page.route("**/rpc/me", (route) => enableBilling(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => enableBilling(route, "bootstrap"));
  await page.route("**/rpc/billing/status", (route) =>
    route.fulfill({
      json: {
        json: billingStatus({
          access: true,
          trialAvailable: false,
          funding: "byok",
          byokTier: "pro",
          state: "active",
          hasCustomer: true,
          computerHoursLeft: 400,
          standardComputerHours: true,
        }),
      },
    }),
  );
  const available = ["standard", "large"];
  const sizes: Record<string, string | null> = { account: "standard", space: null };
  await page.route("**/rpc/cloudComputers/size/get", (route) => {
    const scope: string = route.request().postDataJSON()?.json?.scope;
    const size = sizes[scope] ?? null;
    return route.fulfill({
      json: { json: { savedSize: size, size, available, canManage: true } },
    });
  });
  let sizedTo: unknown = null;
  await page.route("**/rpc/cloudComputers/size/set", async (route) => {
    sizedTo = route.request().postDataJSON()?.json;
    const { scope, size } = sizedTo as { scope: string; size: string | null };
    sizes[scope] = size;
    await route.fulfill({ json: { json: { ok: true } } });
  });
  await page.reload();
  const settings = await openUserSettings(page, "computer");
  const accountSize = settings.getByRole("combobox", { name: "Size", exact: true });
  await expect(accountSize).toHaveText("Standard");
  await expect(settings.getByText("Team Computer")).toHaveCount(0);
  await accountSize.click();
  await expect(page.getByRole("option", { name: "Extra large (uses 4× hours)" })).toBeVisible();
  await captureScreenshot(page, testInfo, "computers-cloud-sizes");
  await page.getByRole("option", { name: "Large (uses 2× hours)" }).click();
  await expect.poll(() => sizedTo).toEqual({ scope: "account", size: "large" });
  await expect(accountSize).toHaveText("Large (uses 2× hours)");
  await expect(settings.getByText("Applies on next start.")).toBeVisible();
  await captureScreenshot(page, testInfo, "computers-account-size");

  await accountSize.click();
  await page.getByRole("option", { name: "Extra large (uses 4× hours)" }).click();
  await expect(settings.getByText("Your plan does not include this size.")).toBeVisible();
  await captureScreenshot(page, testInfo, "computers-size-upgrade");
  await settings.getByRole("button", { name: "Upgrade" }).click();
  await expect(settings).toHaveAttribute("data-settings-section", "billing");

  // A Space follows the account's size until it chooses its own.
  await page.goto("/app?settings=spaces");
  const spaces = page.getByTestId("user-settings");
  await spaces
    .getByRole("button", { name: /^Manage / })
    .first()
    .click();
  const overrides = spaces.getByTestId("space-setting-overrides");
  const spaceSize = overrides.getByRole("combobox", { name: "Computer size" });
  await expect(spaceSize).toHaveText("Same as yours");
  await spaceSize.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "space-computer-size-same");
  await spaceSize.click();
  await page.getByRole("option", { name: "Large (uses 2× hours)" }).click();
  await expect.poll(() => sizedTo).toEqual({ scope: "space", size: "large" });
  await expect(spaceSize).toHaveText("Large (uses 2× hours)");
  await captureScreenshot(page, testInfo, "space-computer-size");
});

test("yearly billing shows the monthly computer reset separately from renewal", async ({
  page,
}, testInfo) => {
  await signup(page, `annual-hours-${Date.now()}@rakazo.test`, "password12", "Demo Customer");
  await completeOnboarding(page);
  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  await page.route("**/rpc/me", (route) => enableBilling(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => enableBilling(route, "bootstrap"));
  const status = billingStatus({
    access: true,
    trialAvailable: false,
    funding: "byok",
    byokTier: "max",
    byokPriceCents: 94800,
    byokInterval: "year",
    state: "active",
    hasCustomer: true,
    currentPeriodEndsAt: "2031-01-15T12:00:00.000Z",
    computerHoursLeft: 180,
    computerHoursResetAt: "2030-02-15T12:00:00.000Z",
  });
  await page.route("**/rpc/billing/status", (route) => route.fulfill({ json: { json: status } }));
  await page.reload();
  const settings = await openUserSettings(page, "billing");
  await expect(settings.getByText("Resets Feb 15, 2030", { exact: true })).toBeVisible();
  await expect(settings.getByText("Renews Jan 15, 2031", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-annual-computer-reset");
});
