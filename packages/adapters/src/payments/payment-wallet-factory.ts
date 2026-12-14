import type { PaymentWalletProvider } from "@autobots/adapter-kit";
import { EmulatorPaymentWalletProvider } from "./payment-wallet-emulator.js";

export type PaymentWalletProviderKind = "none" | "emulator";

/** Blank or unknown values become none so the API still boots and purchase tools stay hidden. */
export function resolvePaymentWalletProvider(
  source: NodeJS.ProcessEnv = process.env,
): PaymentWalletProviderKind {
  const requested = source.PAYMENT_WALLET_PROVIDER?.trim().toLowerCase();
  return requested === "emulator" ? requested : "none";
}

export async function createPaymentWalletProvider(
  source: NodeJS.ProcessEnv = process.env,
): Promise<PaymentWalletProvider | null> {
  return resolvePaymentWalletProvider(source) === "emulator"
    ? new EmulatorPaymentWalletProvider()
    : null;
}
