import type { PublicPlans } from "@rakazo/contracts";

/**
 * Placeholder plans for builds that cannot reach the API, such as offline or preview builds.
 * Deliberately unrealistic, so a page built from them is never mistaken for the price list.
 */
export const PLACEHOLDER_PLANS: PublicPlans = {
  plans: [
    {
      tier: "standard",
      name: "Standard",
      monthlyPriceCents: 100,
      annualPriceCents: 1000,
      includedCreditCents: 50,
      computerSize: "standard",
      computerHours: 10,
    },
    {
      tier: "pro",
      name: "Pro",
      monthlyPriceCents: 200,
      annualPriceCents: 2000,
      includedCreditCents: 100,
      computerSize: "large",
      computerHours: 20,
    },
    {
      tier: "max",
      name: "Max",
      monthlyPriceCents: 300,
      annualPriceCents: 3000,
      includedCreditCents: 200,
      computerSize: "xlarge",
      computerHours: 30,
    },
    {
      tier: "ultra",
      name: "Ultra",
      monthlyPriceCents: 400,
      annualPriceCents: 4000,
      includedCreditCents: 400,
      computerSize: "xlarge",
    },
  ],
};
