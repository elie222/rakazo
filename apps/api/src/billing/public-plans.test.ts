import { billingConfiguration } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { publicPlans } from "./public-plans.js";

describe("public plans", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("shows only what a plan costs and includes, with hours its computer limit buys", () => {
    const configured = billingConfiguration()!;
    const { plans } = configured;
    vi.stubEnv(
      "BILLING_CONFIGURATION",
      JSON.stringify({
        ...configured,
        plans: { ...plans, pro: { ...plans.pro, limits: { computer: 1500, image: 100 } } },
      }),
    );
    const [standard, pro] = publicPlans().plans;
    expect(standard).toEqual({
      tier: "standard",
      name: plans.standard.name,
      monthlyPriceCents: plans.standard.monthlyPriceCents,
      annualPriceCents: plans.standard.annualPriceCents,
      includedCreditCents: plans.standard.includedCreditCents,
      computerSize: plans.standard.computerSize,
    });
    const largeHourUsd = (configured.kinds.computer as { unitPricesUsd: Record<string, number> })
      .unitPricesUsd["large-hour"]!;
    expect(pro?.computerHours).toBeCloseTo(15 / largeHourUsd);
  });

  it("is empty where the deployment sells no plans", () => {
    vi.stubEnv("BILLING_CONFIGURATION", undefined);
    expect(publicPlans()).toEqual({ plans: [] });
  });
});
