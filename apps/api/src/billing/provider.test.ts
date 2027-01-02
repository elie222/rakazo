import { describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../env.js";
import { billingProviders } from "./provider.js";

describe("billing providers", () => {
  const env = { billingEmulator: true, apiHost: "127.0.0.1" } as AppEnv;

  it("refuses to bill without a billing configuration, which would make every plan free", () => {
    expect(billingProviders(env).billingProvider).toBeDefined();
    vi.stubEnv("BILLING_CONFIGURATION", undefined);
    expect(() => billingProviders(env)).toThrow("BILLING_CONFIGURATION is required");
    expect(billingProviders({ ...env, billingEmulator: false }).billingProvider).toBeUndefined();
  });
});
