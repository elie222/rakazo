import type {
  Actor,
  BillingClient,
  BillingStatus,
  ByokInterval,
  ByokPlanQuote,
  ByokTier,
} from "@rakazo/contracts";
import type { ComputerSizes, readComputerUsage } from "./computer-usage.js";
import type { CreditCode } from "./credit-codes.js";
/** Product-side billing: access rules, checkout, and pull-based sync from the provider. */
export interface BillingService extends ComputerSizes {
  readonly modelCreditsEnabled: boolean;
  readonly referralsEnabled: boolean;
  status(actor: Actor): Promise<BillingStatus>;
  /** Lightweight credit-access check for `me` / `bootstrap`, avoiding full billing status queries. */
  modelFundingAccess?(actor: Actor): Promise<{
    creditsAvailable: boolean;
    creditPurchasesEnabled: boolean;
    starterCredits?: boolean;
  }>;
  computerUsage(actor: Actor): ReturnType<typeof readComputerUsage>;
  selectFunding(
    actor: Actor,
    funding: "byok" | "credits",
    client?: BillingClient,
    interval?: ByokInterval,
    tier?: ByokTier,
  ): Promise<{ ok: true; url?: string }>;
  purchaseCredits(
    actor: Actor,
    input: { amountCents: number; monthly: boolean; client?: BillingClient },
  ): Promise<{ url: string }>;
  setMonthlyCredits(
    actor: Actor,
    amountCents: number,
    expectedAmountCents?: number,
  ): Promise<{ ok: true }>;
  checkout(
    actor: Actor,
    client?: BillingClient,
    interval?: ByokInterval,
    tier?: ByokTier,
  ): Promise<{ url: string }>;
  startStorePurchase(actor: Actor, replacePurchaseToken?: string): Promise<{ accountId: string }>;
  /** Whether an organization deleted with this user has a store plan only they can cancel. */
  deletionNeedsStoreCancel(userId: string): Promise<boolean>;
  abandonStorePurchase(actor: Actor): Promise<void>;
  verifyStorePurchase(actor: Actor, token: string): Promise<void>;
  syncStorePurchase(token: string): Promise<void>;
  portal(actor: Actor, client?: BillingClient, flow?: "cancel"): Promise<{ url: string }>;
  /** Ends the organization's trial and bills the first period now. */
  endTrial(actor: Actor): Promise<void>;
  switchToYearly(actor: Actor, quote?: ByokPlanQuote): Promise<void>;
  /** Moves the own-key plan to another tier at the same interval, billing the difference now. */
  changeTier(actor: Actor, tier: ByokTier, quote?: ByokPlanQuote): Promise<void>;
  renewTrial(
    actor: Actor,
    tier: ByokTier,
    interval: ByokInterval,
    quote?: ByokPlanQuote,
  ): Promise<void>;
  /** Re-fetches the customer's subscription and bills the member count if it drifted. */
  sync(customerId: string): Promise<void>;
  /**
   * Reports the customer's plan payments to the partner program and withdraws reversed ones, also
   * for a customer whose organization was deleted. Rejects when a withdrawal failed or the
   * payments could not be read; a failed sale report is left for the next event.
   */
  reportPartnerSales(customerId: string): Promise<void>;
  /** Syncs the actor's organization, e.g. on return from checkout before the webhook lands. */
  syncForActor(actor: Actor): Promise<void>;
  /** Pushes the organization's member count to the provider. Call when members change. */
  syncSeats(organizationId: string): Promise<void>;
  drainSeatUpdates(): Promise<void>;
  cancelForDeletedUser(userId: string): Promise<void>;
  cancelOrganizationSubscriptions(
    organizationId: string,
    expectedCustomerId?: string,
  ): Promise<void>;
  claimReferral(actor: Actor, code: string): Promise<void>;
  /** Owners only: adds a credit code's credits to the organization, once per account. */
  redeemCreditCode(actor: Actor, code: CreditCode): Promise<void>;
}
