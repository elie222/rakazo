import type { BillingConfiguration } from "@rakazo/contracts";

const plan = (
  name: string,
  monthly: number,
  legacyMonthly: number,
  included: number,
  computer: number,
) => ({
  name,
  monthlyPriceCents: monthly,
  annualPriceCents: monthly * 10,
  legacyPriceCents: { month: legacyMonthly, year: (legacyMonthly * 96) / 10 },
  includedCreditCents: included,
  computerAllowanceCents: computer,
  limits: {},
});

/** Fake prices every test runs with; tests read amounts from it rather than repeating them. */
export const TEST_BILLING_CONFIGURATION = {
  kinds: {
    model: { multiple: 1 },
    paid_service: { multiple: 1.5 },
    speech: { multiple: 1 },
    image: { multiple: 1 },
    video: { multiple: 1 },
    computer: { multiple: 1 },
    meeting: { multiple: 1 },
    telephony: { multiple: 1 },
    web_search: { multiple: 1 },
  },
  plans: {
    trial: { includedCreditCents: 150, computerAllowanceCents: 60, limits: {} },
    standard: { ...plan("Standard", 1800, 1500, 300, 600), computerSize: "standard" },
    pro: { ...plan("Pro", 5500, 4900, 900, 1500), computerSize: "large" },
    max: { ...plan("Max", 11000, 9900, 2100, 3000), computerSize: "xlarge" },
    ultra: { ...plan("Ultra", 22000, 19900, 6000, 9000), computerSize: "xlarge" },
  },
  allowances: { mediaCents: 70, speechPercent: 10, creditPlanComputerPercent: 10 },
} satisfies BillingConfiguration;
