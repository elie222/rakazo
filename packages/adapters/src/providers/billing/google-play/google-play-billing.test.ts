import { isUnifiedPlanPrice } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import {
  GooglePlayBillingProvider,
  googlePlayBillingConfigFromEnv,
} from "./google-play-billing.js";
import { GooglePlayEmulator } from "./google-play-emulator.js";

const NOW = Date.parse("2026-12-01T00:00:00Z");

function setup() {
  const play = new GooglePlayEmulator(() => NOW);
  return { play, provider: new GooglePlayBillingProvider(play.config()) };
}

describe("GooglePlayBillingProvider", () => {
  it("reads a trial purchase as a trialing own-key plan bound to its account", async () => {
    const { play, provider } = setup();
    play.buy("token-1", { accountId: "org-1", interval: "year", trial: true });

    const purchase = await provider.readPurchase("token-1");

    expect(purchase).toMatchObject({ accountId: "org-1", acknowledged: false });
    expect(purchase?.snapshot).toMatchObject({
      subscriptionId: expect.stringMatching(/^play_[a-f0-9]{64}$/),
      status: "trialing",
      currentPeriodStartsAt: new Date(NOW),
      byokPlan: true,
      byokPriceCents: 14400,
      byokInterval: "year",
      byokTier: "standard",
      cancelAtPeriodEnd: false,
    });
    expect(purchase?.snapshot?.trialEndsAt).toEqual(purchase?.snapshot?.currentPeriodEndsAt);
    expect(purchase?.snapshot?.paidAt).toBeUndefined();
  });

  it.each([
    ["legacy", "month", 1500, false],
    ["legacy", "year", 14400, false],
    ["unified", "month", 2000, true],
    ["unified", "year", 19200, true],
    ["immediate", "month", 2000, true],
    ["immediate", "year", 19200, true],
  ] as const)(
    "reports %s %s pricing (%i cents, unified=%s)",
    async (plan, interval, expectedCents, unified) => {
      const { play, provider } = setup();
      play.buy(`token-${plan}-${interval}`, { accountId: "org-1", interval, plan });

      const snapshot = (await provider.readPurchase(`token-${plan}-${interval}`))?.snapshot;

      expect(snapshot?.byokPriceCents).toBe(expectedCents);
      expect(isUnifiedPlanPrice("standard", interval, snapshot?.byokPriceCents)).toBe(unified);
      expect(snapshot?.paidAt).toEqual(new Date(NOW));
    },
  );

  it.each(["month", "year"] as const)(
    "anchors the %s allowance to the latest successful order",
    async (interval) => {
      const { play, provider } = setup();
      play.buy("token", { interval });
      const start = "2026-11-17T15:30:00Z";
      play.update("token", {
        startTime: "2025-11-17T15:30:00Z",
        servicePeriodStartTime: start,
        expiryTime: interval === "month" ? "2026-12-17T15:30:00Z" : "2027-11-17T15:30:00Z",
      });
      expect((await provider.readPurchase("token"))?.snapshot?.currentPeriodStartsAt).toEqual(
        new Date(start),
      );
    },
  );

  it("records paidAt from order.createTime when CHARGE_FULL_PRICE defers the service period", async () => {
    const { play, provider } = setup();
    play.buy("token-immediate", { accountId: "org-1", interval: "month", plan: "immediate" });
    const deferredPeriodStart = "2026-12-08T00:00:00Z";
    play.update("token-immediate", {
      orderCreateTime: new Date(NOW).toISOString(),
      servicePeriodStartTime: deferredPeriodStart,
      expiryTime: "2027-01-08T00:00:00Z",
    });

    const snapshot = (await provider.readPurchase("token-immediate"))?.snapshot;

    expect(snapshot?.paidAt).toEqual(new Date(NOW));
    expect(snapshot?.currentPeriodStartsAt).toEqual(new Date(deferredPeriodStart));
  });

  it.each([
    ["SUBSCRIPTION_STATE_ACTIVE", true, "active", true],
    ["SUBSCRIPTION_STATE_ACTIVE", false, "canceled", false],
    ["SUBSCRIPTION_STATE_IN_GRACE_PERIOD", false, "canceled", false],
    ["SUBSCRIPTION_STATE_IN_GRACE_PERIOD", true, "canceled", false],
    ["SUBSCRIPTION_STATE_CANCELED", true, "active", true],
    ["SUBSCRIPTION_STATE_CANCELED", false, "canceled", false],
    ["SUBSCRIPTION_STATE_ON_HOLD", false, "past_due", false],
    ["SUBSCRIPTION_STATE_PAUSED", false, "paused", false],
    ["SUBSCRIPTION_STATE_EXPIRED", false, "canceled", false],
  ])("maps %s (unexpired: %s) to %s", async (state, unexpired, status, paid) => {
    const { play, provider } = setup();
    play.buy("token-1", { accountId: "org-1" });
    play.update("token-1", {
      subscriptionState: state,
      autoRenewEnabled: state !== "SUBSCRIPTION_STATE_CANCELED",
      expiryTime: new Date(NOW + (unexpired ? 1 : -1) * 86_400_000).toISOString(),
    });

    const snapshot = (await provider.readPurchase("token-1"))?.snapshot;

    expect(snapshot?.status).toBe(status);
    expect(Boolean(snapshot?.paidAt)).toBe(paid);
    expect(snapshot?.cancelAtPeriodEnd).toBe(state === "SUBSCRIPTION_STATE_CANCELED" && unexpired);
    expect(snapshot?.endedAt !== null).toBe(status === "canceled");
  });

  it("cancels a trial immediately when its first payment enters grace period", async () => {
    const { play, provider } = setup();
    play.buy("token-trial-grace", { accountId: "org-1", trial: true });
    play.update("token-trial-grace", {
      subscriptionState: "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
      expiryTime: new Date(NOW + 7 * 86_400_000).toISOString(),
    });

    const snapshot = (await provider.readPurchase("token-trial-grace"))?.snapshot;

    expect(snapshot?.status).toBe("canceled");
    expect(snapshot?.trialEndsAt).toBeNull();
    expect(snapshot?.endedAt).toEqual(new Date(NOW));
    expect(snapshot?.paidAt).toBeUndefined();
  });

  it("returns null for a token Play does not know", async () => {
    const { provider } = setup();
    expect(await provider.readPurchase("missing")).toBeNull();
  });

  it("acknowledges and cancels the purchase", async () => {
    const { play, provider } = setup();
    play.buy("token-1", { accountId: "org-1" });

    await provider.acknowledge("token-1");
    await provider.cancel("token-1");

    expect(await provider.readPurchase("token-1")).toMatchObject({
      acknowledged: true,
      snapshot: { status: "active", cancelAtPeriodEnd: true },
    });
  });

  it("links to Play's subscription page for the app", () => {
    const { provider } = setup();
    expect(provider.manageUrl()).toBe(
      "https://play.google.com/store/account/subscriptions?sku=own_key&package=com.example.app",
    );
  });

  describe("parseNotification", () => {
    const renewal = { subscriptionNotification: { notificationType: 2, purchaseToken: "t-1" } };

    it("names the purchase of an authentic subscription notification", async () => {
      const { play, provider } = setup();
      const { raw, headers } = play.push(renewal);
      expect(await provider.parseNotification(raw, headers)).toEqual({ purchaseToken: "t-1" });
    });

    it("names a refunded subscription and ignores other products and apps", async () => {
      const { play, provider } = setup();
      const voided = play.push({
        voidedPurchaseNotification: { purchaseToken: "t-2", productType: 1, refundType: 1 },
      });
      const oneTime = play.push({
        voidedPurchaseNotification: { purchaseToken: "t-3", productType: 2, refundType: 1 },
      });
      const otherApp = play.push({ ...renewal, packageName: "com.other.app" });
      expect(await provider.parseNotification(voided.raw, voided.headers)).toEqual({
        purchaseToken: "t-2",
      });
      expect(await provider.parseNotification(oneTime.raw, oneTime.headers)).toBe("ignored");
      expect(await provider.parseNotification(otherApp.raw, otherApp.headers)).toBe("ignored");
    });

    it.each([
      ["another audience", { aud: "https://elsewhere.test" }],
      ["another Google account", { email: "someone@example.iam.gserviceaccount.com" }],
      ["another issuer", { iss: "https://issuer.example.test" }],
    ])("refuses a push token for %s", async (_name, claims) => {
      const { play, provider } = setup();
      const { raw, headers } = play.push(renewal, claims);
      expect(await provider.parseNotification(raw, headers)).toBeNull();
    });

    it("refuses a push without a valid signature", async () => {
      const { play, provider } = setup();
      const { raw, headers } = play.push(renewal);
      const [header, payload] = headers.get("authorization")!.slice(7).split(".");
      const forged = new Headers({ authorization: `Bearer ${header}.${payload}.AAAA` });
      expect(await provider.parseNotification(raw, forged)).toBeNull();
      expect(await provider.parseNotification(raw, new Headers())).toBeNull();
    });
  });
});

describe("googlePlayBillingConfigFromEnv", () => {
  it("stays off until configured and refuses a partial configuration", () => {
    expect(googlePlayBillingConfigFromEnv({})).toBeUndefined();
    expect(() =>
      googlePlayBillingConfigFromEnv({ storeBillingConfig: '{"packageName":"com.example"}' }),
    ).toThrow("STORE_BILLING_CONFIG");
  });
});
