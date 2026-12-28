import type { ByokTier } from "@rakazo/contracts";
import { TRIAL_DAYS } from "@rakazo/contracts";
import { APP_URL, SELF_HOST_GUIDE_PATH } from "./site";

/**
 * The published price list. The app takes plans from the deployment's billing configuration, which
 * the marketing site cannot read, so these must be changed together with it.
 */
const PUBLISHED_PLANS: Record<
  ByokTier,
  {
    name: string;
    monthlyCents: number;
    annualCents: number;
    computerAllowanceCents: number;
    aiUsageMultiple: number;
  }
> = {
  standard: {
    name: "Standard",
    monthlyCents: 2000,
    annualCents: 19200,
    computerAllowanceCents: 750,
    aiUsageMultiple: 1,
  },
  pro: {
    name: "Pro",
    monthlyCents: 5000,
    annualCents: 48000,
    computerAllowanceCents: 2000,
    aiUsageMultiple: 3,
  },
  max: {
    name: "Max",
    monthlyCents: 10000,
    annualCents: 96000,
    computerAllowanceCents: 4000,
    aiUsageMultiple: 7,
  },
  ultra: {
    name: "Ultra",
    monthlyCents: 20000,
    annualCents: 192000,
    computerAllowanceCents: 12000,
    aiUsageMultiple: 20,
  },
};
const PUBLISHED_TRIAL_COMPUTER_CENTS = 100;

function dollars(cents: number) {
  const rounded = Math.round(cents);
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: rounded % 100 === 0 ? 0 : 2,
  }).format(rounded / 100);
}

const STANDARD = PUBLISHED_PLANS.standard;

function trialHref(tier: ByokTier) {
  return `${APP_URL}/app?${new URLSearchParams({ plans: tier, interval: "year" })}`;
}

export type PricingPlan = {
  name: string;
  price: string;
  note?: string;
  /** The same plan billed yearly, for the billing toggle. */
  yearly?: { price: string; note: string };
  features: string[];
  action: { label: string; href: string };
};

/** Ends each computer hover, so the hours don't read as a meter on everything a bot does. */
const COMPUTER_TIME_NOTE =
  "Counts only while your bot uses its computer, which most work doesn't need. It pauses when idle.";

function yearlyPrice(annualCents: number) {
  return {
    price: `${dollars(annualCents / 12)}/mo`,
    note: `${dollars(annualCents)} billed yearly`,
  };
}

/** How much less paying yearly costs than twelve monthly payments, in whole percent. */
export const YEARLY_SAVING_PERCENT = Math.round(
  (1 - STANDARD.annualCents / (STANDARD.monthlyCents * 12)) * 100,
);

const SANDBOX_PROVIDERS = [
  "Docker",
  "Kubernetes",
  "Incus",
  "Boat",
  "Boxd",
  "CreateOS",
  "Daytona",
  "DigitalOcean",
  "E2B",
  "InstaBox",
  "Novita",
  "Railway",
  "Wuying",
  "Apple container",
];

const SELF_HOSTED_PLAN: PricingPlan = {
  name: "Self-hosted",
  price: "Free",
  features: [
    "Open source, Apache-2.0",
    "Your server or your own computer",
    "Bot computers in Docker or a sandbox",
    "Any model you connect",
  ],
  action: { label: "Self-hosting guide", href: SELF_HOST_GUIDE_PATH },
};

const COMPUTER_LABELS: Record<ByokTier, string> = {
  standard: "Standard computer",
  pro: "Large computer",
  max: "XL computer",
  ultra: "XL computer",
};

const TIER_PLANS: PricingPlan[] = (Object.keys(PUBLISHED_PLANS) as ByokTier[]).map((tier) => {
  const terms = PUBLISHED_PLANS[tier];
  const yearly = yearlyPrice(terms.annualCents);
  return {
    name: terms.name,
    price: `${dollars(terms.monthlyCents)}/mo`,
    note: `${yearly.price} billed yearly`,
    yearly,
    features: [
      terms.aiUsageMultiple === 1 ? "AI included" : `${terms.aiUsageMultiple}× AI usage`,
      "Bring your ChatGPT, Claude, or API key",
      COMPUTER_LABELS[tier],
      `${TRIAL_DAYS}-day free trial`,
    ],
    action: { label: "Start free trial", href: trialHref(tier) },
  };
});

export const PRICING_PLANS: PricingPlan[] = TIER_PLANS;

/** Self-hosted free option, shown in the strip below the cloud plan cards. */
export const CREDITS_PLAN: PricingPlan = {
  name: SELF_HOSTED_PLAN.name,
  price: SELF_HOSTED_PLAN.price,
  note: "Open source, Apache-2.0. Run on your server or your own computer with any model.",
  features: SELF_HOSTED_PLAN.features,
  action: SELF_HOSTED_PLAN.action,
};

/** A comparison cell: included, not included, or a short value with optional detail on hover. */
export type PricingCell = boolean | string | { label: string; detail: string };

const TIERS = (Object.keys(PUBLISHED_PLANS) as ByokTier[]).map((tier) => {
  const terms = PUBLISHED_PLANS[tier];
  return {
    tier,
    name: terms.name,
    monthlyCents: terms.monthlyCents,
    price: `${dollars(terms.monthlyCents)}/mo`,
    yearlyPrice: yearlyPrice(terms.annualCents).price,
    computerAllowanceCents: terms.computerAllowanceCents,
    aiUsageMultiple: terms.aiUsageMultiple,
  };
});

/** Compare allowances at the same size without assuming a provider's hourly rate. */
const USAGE_MULTIPLE_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
function tierComputerCell(tier: (typeof TIERS)[number]): PricingCell {
  const usage = tier.computerAllowanceCents / STANDARD.computerAllowanceCents;
  return {
    label: usage === 1 ? "Included" : `${USAGE_MULTIPLE_FORMAT.format(usage)}× the allowance`,
    detail: `${dollars(tier.computerAllowanceCents)} in computer time a month. ${COMPUTER_TIME_NOTE}`,
  };
}

function tierAiCell(tier: (typeof TIERS)[number]): PricingCell {
  return tier.aiUsageMultiple === 1 ? "Included" : `${tier.aiUsageMultiple}× AI usage`;
}

const COLUMN_COUNT = TIERS.length + 1;
const included = (cell: PricingCell): PricingCell[] => Array(COLUMN_COUNT).fill(cell);

export const PRICING_COMPARISON = {
  // Short button labels so they fit the narrow columns.
  columns: [
    {
      name: SELF_HOSTED_PLAN.name,
      price: SELF_HOSTED_PLAN.price,
      action: { ...SELF_HOSTED_PLAN.action, label: "Self-host" },
    },
    ...TIERS.map((tier) => ({
      name: tier.name,
      price: tier.price,
      yearlyPrice: tier.yearlyPrice,
      action: {
        label: "Start trial",
        href: trialHref(tier.tier),
        ariaLabel: `Start ${tier.name} trial`,
      },
    })),
  ],
  /** Most important first: what sets Rakazo apart, then the limits. */
  rows: [
    {
      feature: "Included AI",
      cells: [false, ...TIERS.map(tierAiCell)],
    },
    {
      feature: "Your own AI",
      hint: "Connect ChatGPT, Claude, or any API key for unlimited usage.",
      cells: included("Unlimited"),
    },
    {
      feature: "Sandbox",
      cells: [
        {
          label: `Your computer or any of ${SANDBOX_PROVIDERS.length}`,
          detail: `Your own computer through the desktop app, or ${SANDBOX_PROVIDERS.join(", ")}`,
        },
        ...TIERS.map(() => "Included"),
      ],
    },
    { feature: "Integrations and MCP", cells: included(true) },
    {
      feature: "Bot computer",
      hint: "A computer your bot can use to run code, edit files, and browse.",
      cells: ["Unlimited", ...TIERS.map(tierComputerCell)],
    },
    { feature: "EU hosting", cells: ["Your choice", ...TIERS.map(() => true)] },
    {
      feature: "Free trial",
      cells: [
        false,
        ...TIERS.map(() => ({
          label: `${TRIAL_DAYS} days`,
          detail: `Includes ${dollars(PUBLISHED_TRIAL_COMPUTER_CENTS)} in computer time and starter AI credits`,
        })),
      ],
    },
    { feature: "Open source", cells: included(true) },
  ] satisfies { feature: string; hint?: string; cells: PricingCell[] }[],
};

export const PRICE_OFFERS: readonly (
  | { name: string; monthlyCents: number }
  | { name: string; fromMonthlyCents: number; description: string }
)[] = [
  { name: SELF_HOSTED_PLAN.name, monthlyCents: 0 },
  ...TIERS.map((tier) => ({ name: tier.name, monthlyCents: tier.monthlyCents })),
];

function markdownCell(cell: PricingCell) {
  if (cell === true) return "Yes";
  if (cell === false) return "—";
  return typeof cell === "string"
    ? cell.replaceAll("\n", ", ")
    : `${cell.label.replaceAll("\n", ", ")} (${cell.detail})`;
}

function planMarkdown(plan: PricingPlan) {
  return `## ${plan.name}

${plan.price}${plan.note ? ` (${plan.note})` : ""}

${plan.features.map((feature) => `- ${feature}`).join("\n")}

[${plan.action.label}](${new URL(plan.action.href, "https://rakazo.com").href})`;
}

export const PRICING_MARKDOWN = `# Rakazo pricing

${[...PRICING_PLANS, CREDITS_PLAN].map(planMarkdown).join("\n\n")}

## Compare plans

| | ${PRICING_COMPARISON.columns.map((column) => `${column.name} (${column.price})`).join(" | ")} |
| --- | ${PRICING_COMPARISON.columns.map(() => "---").join(" | ")} |
${PRICING_COMPARISON.rows.map((row) => `| ${"hint" in row ? `${row.feature} (${row.hint})` : row.feature} | ${row.cells.map(markdownCell).join(" | ")} |`).join("\n")}
`;
