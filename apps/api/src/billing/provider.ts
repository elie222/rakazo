import { BillingEmulator } from "@rakazo/adapters";
import { isLocalhostOrLoopbackIp } from "@rakazo/contracts";
import type { AppEnv } from "../env.js";

export function localBillingProvider(env: AppEnv) {
  if (!env.billingEmulator) return undefined;
  if (!isLocalhostOrLoopbackIp(env.apiHost)) {
    throw new Error("BILLING_EMULATOR requires API_HOST to be a loopback host");
  }
  return new BillingEmulator({ modelCredits: true });
}
