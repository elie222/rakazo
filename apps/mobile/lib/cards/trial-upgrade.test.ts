import { expect, it } from "vitest";
import { mobileTrialUpgradeMode } from "./trial-upgrade";

const offer = {
  productId: "own_key",
  offerToken: "now-m",
  price: "$20.00",
  trial: false,
};

it("enables Play immediate trial-end on Android store trials once the offer loads", () => {
  const status = { state: "trialing" as const, canManage: true, storeManaged: true as const };
  expect(
    mobileTrialUpgradeMode({
      platform: "android",
      readOnly: false,
      webCheckout: false,
      status,
      storeOffer: offer,
    }),
  ).toBe("play_end_trial");
  expect(
    mobileTrialUpgradeMode({
      platform: "android",
      readOnly: false,
      webCheckout: false,
      status,
      storeOffer: null,
    }),
  ).toBe("info_only");
});

it("degrades safely on iOS App Store trials without offering a broken button", () => {
  expect(
    mobileTrialUpgradeMode({
      platform: "ios",
      readOnly: false,
      webCheckout: false,
      status: { state: "trialing", canManage: true, storeManaged: true },
      storeOffer: offer,
    }),
  ).toBe("ios_store_wait");
});

it("offers Stripe endTrial for web-managed trials and settles to active once paid", () => {
  expect(
    mobileTrialUpgradeMode({
      platform: "ios",
      readOnly: false,
      webCheckout: true,
      status: { state: "trialing", canManage: true },
      storeOffer: null,
    }),
  ).toBe("web_end_trial");
  expect(
    mobileTrialUpgradeMode({
      platform: "android",
      readOnly: false,
      webCheckout: false,
      status: { state: "active", canManage: true, storeManaged: true },
      storeOffer: null,
    }),
  ).toBe("active");
});
