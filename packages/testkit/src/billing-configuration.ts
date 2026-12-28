import type { BillingConfiguration } from "@rakazo/contracts";

const plan = (name: string, monthly: number, legacyMonthly: number, included: number) => ({
  name,
  monthlyPriceCents: monthly,
  annualPriceCents: monthly * 10,
  legacyPriceCents: { month: legacyMonthly, year: (legacyMonthly * 96) / 10 },
  includedCreditCents: included,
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
    computer: {
      unitPricesUsd: { "standard-hour": 0.05, "large-hour": 0.1, "xlarge-hour": 0.2 },
    },
    meeting: { multiple: 1 },
    telephony: { multiple: 1 },
    web_search: { multiple: 1 },
  },
  plans: {
    trial: { includedCreditCents: 150, limits: {} },
    standard: { ...plan("Standard", 1800, 1500, 300), computerSize: "standard" },
    pro: { ...plan("Pro", 5500, 4900, 900), computerSize: "large" },
    max: { ...plan("Max", 11000, 9900, 2100), computerSize: "xlarge" },
    ultra: { ...plan("Ultra", 22000, 19900, 6000), computerSize: "xlarge" },
  },
} satisfies BillingConfiguration;
