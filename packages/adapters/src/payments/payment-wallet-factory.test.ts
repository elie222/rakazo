import { describe, expect, it } from "vitest";
import {
  createPaymentWalletProvider,
  resolvePaymentWalletProvider,
} from "./payment-wallet-factory.js";

describe("payment wallet composition", () => {
  it("soft-falls to none for blank, unknown, and missing values", () => {
    for (const value of [undefined, "", "  ", "none", "link", "stripe", "paypal"]) {
      expect(resolvePaymentWalletProvider({ PAYMENT_WALLET_PROVIDER: value })).toBe("none");
    }
    expect(resolvePaymentWalletProvider({ PAYMENT_WALLET_PROVIDER: "EMULATOR" })).toBe("emulator");
  });

  it("creates a wallet only for the emulator", async () => {
    expect(await createPaymentWalletProvider({})).toBeNull();
    expect(await createPaymentWalletProvider({ PAYMENT_WALLET_PROVIDER: "bogus" })).toBeNull();
    const emulator = await createPaymentWalletProvider({ PAYMENT_WALLET_PROVIDER: "emulator" });
    expect(emulator?.describe().capabilities.offline).toBe(true);
  });
});
