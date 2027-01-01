import { createHash } from "node:crypto";
import type { BillingProvider, BillingSubscriptionSnapshot } from "@rakazo/adapter-kit";
import type { BillingAccount, PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

const CARD_FUNDINGS = new Set(["credit", "debit", "prepaid", "unknown"]);
const COUNTRY_CODE = /^[a-z]{2}$/;

/**
 * One card rule for `BILLING_BLOCKED_TRIAL_CARDS`. A card is blocked when every specified field
 * equals the card's reported attribute.
 */
export interface BlockedTrialCardRule {
  brand?: string;
  funding?: string;
  country?: string;
}

/**
 * Parses `BILLING_BLOCKED_TRIAL_CARDS` into rules. Entries are comma- or whitespace-separated;
 * within an entry, `:` combines predicates (AND). Two-letter codes test `country`, funding words
 * (`credit`, `debit`, `prepaid`, `unknown`) test `funding`, and other tokens test `brand`.
 */
export function parseBlockedTrialCards(value: string | undefined): BlockedTrialCardRule[] {
  const rules: BlockedTrialCardRule[] = [];
  for (const entry of (value ?? "").split(/[\s,]+/)) {
    const tokens = entry
      .split(":")
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.length === 0) continue;
    const rule: BlockedTrialCardRule = {};
    for (const token of tokens) {
      if (CARD_FUNDINGS.has(token)) rule.funding = token;
      else if (COUNTRY_CODE.test(token)) rule.country = token.toUpperCase();
      else rule.brand = token;
    }
    if (rule.brand || rule.funding || rule.country) rules.push(rule);
  }
  return rules;
}

/** True when any configured rule matches the card's reported brand, funding, and country. */
export function isBlockedTrialCard(
  card: { cardBrand?: string; cardFunding?: string; cardCountry?: string },
  rules: readonly BlockedTrialCardRule[] | undefined,
): boolean {
  if (!rules || rules.length === 0) return false;
  const brand = card.cardBrand?.trim().toLowerCase();
  const funding = card.cardFunding?.trim().toLowerCase();
  const country = card.cardCountry?.trim().toUpperCase();
  return rules.some(
    (rule) =>
      (!rule.brand || rule.brand === brand) &&
      (!rule.funding || rule.funding === funding) &&
      (!rule.country || rule.country === country),
  );
}

export function trialCardClaim(fingerprint: string, customerId: string, subscriptionId: string) {
  const cardDigest = createHash("sha256").update(fingerprint).digest("hex");
  const trialDigest = createHash("sha256")
    .update(JSON.stringify([customerId, subscriptionId]))
    .digest("hex");
  return { cardDigest, trialDigest };
}

// A unique insert arbitrates simultaneous checkouts. A replay belongs to the same trial.
async function claimTrialCard(
  prisma: PrismaClient,
  fingerprint: string,
  customerId: string,
  subscriptionId: string,
) {
  const { cardDigest, trialDigest } = trialCardClaim(fingerprint, customerId, subscriptionId);
  const inserted = await prisma.trialCardClaim.createMany({
    data: { cardDigest, trialDigest },
    skipDuplicates: true,
  });
  if (inserted.count) return true;
  const claim = await prisma.trialCardClaim.findUniqueOrThrow({ where: { cardDigest } });
  return claim.trialDigest === trialDigest;
}

export async function loadAllowedSubscription(
  prisma: PrismaClient,
  provider: BillingProvider,
  account: BillingAccount,
  rules: readonly BlockedTrialCardRule[] | undefined,
): Promise<{ snapshot: BillingSubscriptionSnapshot | null; trialCardBlocked: boolean }> {
  const { customerId } = account;
  const live = await provider.getCustomerSubscription(customerId);
  if (live?.status !== "trialing" || live.paidAt)
    return { snapshot: live, trialCardBlocked: false };

  // A replacement payment method on an existing trial isn't a new trial start.
  const continuing =
    account.status === "trialing" && account.subscriptionId === live.subscriptionId;
  if (
    isBlockedTrialCard(live, rules) ||
    (!continuing &&
      live.cardFingerprint &&
      !(await claimTrialCard(prisma, live.cardFingerprint, customerId, live.subscriptionId)))
  ) {
    getLogger().warn("blocked trial card cancelled", {
      "billing.customer_id": customerId,
      ...(live.cardBrand ? { "billing.card_brand": live.cardBrand } : {}),
      ...(live.cardFunding ? { "billing.card_funding": live.cardFunding } : {}),
      ...(live.cardCountry ? { "billing.card_country": live.cardCountry } : {}),
    });
    await provider.cancelTrial(customerId, live.subscriptionId);
    const snapshot = await provider.getCustomerSubscription(customerId);
    if (snapshot?.status === "trialing") throw new Error("Trial changed during card check");
    return { snapshot, trialCardBlocked: true };
  }
  return { snapshot: live, trialCardBlocked: false };
}
