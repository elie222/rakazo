import type { ComputerSize, PublicPlan } from "@rakazo/contracts";
import { PUBLIC_PLANS_PATH, PublicPlansSchema, TRIAL_DAYS } from "@rakazo/contracts";
import { PLACEHOLDER_PLANS } from "./pricing-fixture";
import { APP_URL, SELF_HOST_GUIDE_PATH } from "./site";

/** Where the build reads the plans on sale; the hosted app unless `PRICING_API_URL` names another. */
const PLANS_URL = new URL(PUBLIC_PLANS_PATH, process.env.PRICING_API_URL?.trim() || APP_URL);

/**
 * The plans the hosted app sells, read once at build time so the page matches them without prices
 * in this repository. A production build without them fails rather than ship wrong prices; any
 * other build falls back to placeholders so it works offline.
 */
async function publishedPlans(): Promise<PublicPlan[]> {
  try {
    const response = await fetch(PLANS_URL, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { plans } = PublicPlansSchema.parse(await response.json());
    if (!plans.length) throw new Error("no plans on sale");
    return plans;
  } catch (error) {
    const reason = `Could not read plans from ${PLANS_URL.href}: ${error instanceof Error ? error.message : error}`;
    if (process.env.VERCEL_ENV === "production") throw new Error(reason);
    console.warn(`${reason}. Building the pricing page with placeholder plans.`);
    return PLACEHOLDER_PLANS.plans;
  }
}

/** The plans on sale, for marketing pages that quote a plan's price. */
export const PUBLISHED_PLANS: readonly PublicPlan[] = await publishedPlans();

function dollars(cents: number) {
  const rounded = Math.round(cents);
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: rounded % 100 === 0 ? 0 : 2,
  }).format(rounded / 100);
}

function trialHref(plan: PublicPlan) {
  const interval = plan.annualPriceCents === null ? "month" : "year";
  return `${APP_URL}/app?${new URLSearchParams({ plans: plan.tier, interval })}`;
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

function yearlyPrice(annualCents: number | null) {
  return annualCents === null
    ? undefined
    : { price: `${dollars(annualCents / 12)}/mo`, note: `${dollars(annualCents)} billed yearly` };
}

/** How much less paying yearly costs than twelve monthly payments, in whole percent. */
const yearlyPlan = PUBLISHED_PLANS.find((plan) => plan.annualPriceCents !== null);
export const YEARLY_SAVING_PERCENT = yearlyPlan
  ? Math.round((1 - yearlyPlan.annualPriceCents! / (yearlyPlan.monthlyPriceCents * 12)) * 100)
  : null;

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

const COMPUTER_SIZES: Record<ComputerSize, string> = {
  standard: "Standard",
  large: "Large",
  xlarge: "XL",
};

/** The plan's computer, with the hours its computer limit buys when it sets one. */
function computerTime(plan: PublicPlan) {
  const hours = Math.round(plan.computerHours ?? 0);
  const size = COMPUTER_SIZES[plan.computerSize];
  return `${size} computer${hours ? `, ${hours} hours a month` : ""}`;
}

export const PRICING_PLANS: PricingPlan[] = PUBLISHED_PLANS.map((plan) => {
  const yearly = yearlyPrice(plan.annualPriceCents);
  return {
    name: plan.name,
    price: `${dollars(plan.monthlyPriceCents)}/mo`,
    note: yearly && `${yearly.price} billed yearly`,
    yearly,
    features: [
      `${dollars(plan.includedCreditCents)} of credits included each month`,
      computerTime(plan),
      "Bring your ChatGPT, Claude, or API key",
      `${TRIAL_DAYS}-day free trial`,
    ],
    action: { label: "Start free trial", href: trialHref(plan) },
  };
});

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

const COLUMN_COUNT = PUBLISHED_PLANS.length + 1;
const included = (cell: PricingCell): PricingCell[] => Array(COLUMN_COUNT).fill(cell);

export const PRICING_COMPARISON = {
  // Short button labels so they fit the narrow columns.
  columns: [
    {
      name: SELF_HOSTED_PLAN.name,
      price: SELF_HOSTED_PLAN.price,
      action: { ...SELF_HOSTED_PLAN.action, label: "Self-host" },
    },
    ...PUBLISHED_PLANS.map((plan) => ({
      name: plan.name,
      price: `${dollars(plan.monthlyPriceCents)}/mo`,
      yearlyPrice: yearlyPrice(plan.annualPriceCents)?.price,
      action: {
        label: "Start trial",
        href: trialHref(plan),
        ariaLabel: `Start ${plan.name} trial`,
      },
    })),
  ],
  /** Most important first: what sets Rakazo apart, then the limits. */
  rows: [
    {
      feature: "Included credits",
      hint: "Spent on AI and your bot's computer each month.",
      cells: [false, ...PUBLISHED_PLANS.map((plan) => `${dollars(plan.includedCreditCents)}/mo`)],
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
        ...PUBLISHED_PLANS.map(() => "Included"),
      ],
    },
    { feature: "Integrations and MCP", cells: included(true) },
    {
      feature: "Bot computer",
      hint: "A computer your bot can use to run code, edit files, and browse.",
      cells: [
        "Unlimited",
        ...PUBLISHED_PLANS.map((plan) => ({
          label: computerTime(plan),
          detail: COMPUTER_TIME_NOTE,
        })),
      ],
    },
    { feature: "EU hosting", cells: ["Your choice", ...PUBLISHED_PLANS.map(() => true)] },
    {
      feature: "Free trial",
      cells: [false, ...PUBLISHED_PLANS.map(() => `${TRIAL_DAYS} days`)],
    },
    { feature: "Open source", cells: included(true) },
  ] satisfies { feature: string; hint?: string; cells: PricingCell[] }[],
};

export const PRICE_OFFERS: readonly (
  | { name: string; monthlyCents: number }
  | { name: string; fromMonthlyCents: number; description: string }
)[] = [
  { name: SELF_HOSTED_PLAN.name, monthlyCents: 0 },
  ...PUBLISHED_PLANS.map((plan) => ({ name: plan.name, monthlyCents: plan.monthlyPriceCents })),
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
