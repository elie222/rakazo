import type { PublicPlans } from "@rakazo/contracts";
import { ByokTierSchema, PUBLIC_PLANS_PATH, sandboxAllowanceHours } from "@rakazo/contracts";
import { byokTierTerms, computerHourPriceMicros } from "@rakazo/db";
import type { Hono } from "hono";

/** The plans on sale, as the pricing page shows them; empty where the deployment sells none. */
export function publicPlans(): PublicPlans {
  return {
    plans: ByokTierSchema.options.flatMap((tier) => {
      const terms = byokTierTerms(tier);
      if (!terms) return [];
      const computerCents = terms.limits.computer;
      const hourMicros = computerHourPriceMicros(terms.computerSize) ?? 0;
      return [
        {
          tier,
          name: terms.name,
          monthlyPriceCents: terms.monthlyPriceCents,
          annualPriceCents: terms.annualPriceCents,
          includedCreditCents: terms.includedCreditCents,
          computerSize: terms.computerSize,
          ...(computerCents !== undefined &&
            hourMicros > 0 && { computerHours: sandboxAllowanceHours(computerCents, hourMicros) }),
        },
      ];
    }),
  };
}

export function mountPublicPlans(app: Hono) {
  app.get(PUBLIC_PLANS_PATH, (c) => {
    c.header("cache-control", "public, max-age=300");
    return c.json(publicPlans());
  });
}
