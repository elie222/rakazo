import { DAY_MS } from "@rakazo/core";
import { isUnifiedPlanPrice } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { AppStoreBillingProvider, appStoreBillingConfigFromEnv } from "./app-store-billing.js";
import { AppStoreEmulator } from "./app-store-emulator.js";

const NOW = Date.parse("2026-12-01T00:00:00Z");

function setup() {
  const store = new AppStoreEmulator(() => NOW);
  return { store, provider: new AppStoreBillingProvider(store.config()) };
}

describe("AppStoreBillingProvider", () => {
  it("reads a trial as a trialing own-key plan bound to its account", async () => {
    const { store, provider } = setup();
    const token = store.buy("1", { accountId: "ORG-1", interval: "year", freeTrial: true });

    const purchase = await provider.readPurchase(token);

    expect(purchase).toMatchObject({
      accountId: "org-1",
      snapshot: {
        subscriptionId: expect.stringMatching(/^apple_[a-f0-9]{64}$/),
        status: "trialing",
        trialEndsAt: new Date(NOW + 7 * DAY_MS),
        byokPriceCents: 14400,
        byokInterval: "year",
        byokTier: "standard",
        cancelAtPeriodEnd: false,
      },
    });
    expect(purchase?.snapshot?.paidAt).toBeUndefined();
  });

  it.each([
    ["10", "legacy", "month", 1500, false],
    ["11", "legacy", "year", 14400, false],
    ["12", "unified", "month", 2000, true],
    ["13", "unified", "year", 19200, true],
  ] as const)(
    "reports %s %s pricing (%i cents, unified=%s)",
    async (id, plan, interval, expectedCents, unified) => {
      const { store, provider } = setup();
      const token = store.buy(id, { accountId: "org-1", interval, plan });

      const snapshot = (await provider.readPurchase(token))?.snapshot;

      expect(snapshot?.byokPriceCents).toBe(expectedCents);
      expect(isUnifiedPlanPrice("standard", interval, snapshot?.byokPriceCents)).toBe(unified);
    },
  );

  it.each([
    ["active", { status: 1 }, "active", true],
    ["active but past its end", { status: 1, expiresDate: NOW - 1 }, "canceled", false],
    ["expired", { status: 2, expiresDate: NOW - 1 }, "canceled", false],
    ["in billing retry", { status: 3, expiresDate: NOW - 1 }, "past_due", false],
    [
      "in its grace period",
      { status: 4, expiresDate: NOW - 1, gracePeriodExpiresDate: NOW + DAY_MS },
      "active",
      false,
    ],
    [
      "a trial whose first charge failed",
      { status: 4, freeTrial: true, expiresDate: NOW - 1, gracePeriodExpiresDate: NOW + DAY_MS },
      "past_due",
      false,
    ],
    ["refunded", { status: 5, revocationDate: NOW - 1 }, "canceled", false],
  ])("maps a subscription that is %s", async (_name, change, status, paid) => {
    const { store, provider } = setup();
    const token = store.buy("1", change);
    const snapshot = (await provider.readPurchase(token))?.snapshot;
    expect(snapshot?.status).toBe(status);
    expect(Boolean(snapshot?.paidAt)).toBe(paid);
    expect(snapshot?.endedAt !== null).toBe(status === "canceled");
  });

  it("keeps access until the period ends after the subscriber cancels", async () => {
    const { store, provider } = setup();
    const token = store.buy("1", { autoRenew: false });
    expect((await provider.readPurchase(token))?.snapshot).toMatchObject({
      status: "active",
      cancelAtPeriodEnd: true,
    });
  });

  it("reads TestFlight and App Review purchases without counting a payment", async () => {
    const { store, provider } = setup();
    const snapshot = (await provider.readPurchase(store.buy("1", { environment: "Sandbox" })))
      ?.snapshot;
    expect(snapshot?.status).toBe("active");
    expect(snapshot?.paidAt).toBeUndefined();
  });

  it("returns nothing for unknown purchases and other products", async () => {
    const { store, provider } = setup();
    expect(await provider.readPurchase("app-store:404")).toBeNull();
    expect(await provider.readPurchase("app-store:../1")).toBeNull();
    const other = store.buy("2", { productId: "something_else" });
    expect((await provider.readPurchase(other))?.snapshot).toBeNull();
  });
});

it("stays off until configured and refuses a partial configuration", () => {
  expect(appStoreBillingConfigFromEnv({})).toBeUndefined();
  expect(() => appStoreBillingConfigFromEnv({ appStoreBillingConfig: '{"keyId":"key"}' })).toThrow(
    "APP_STORE_BILLING_CONFIG",
  );
});
