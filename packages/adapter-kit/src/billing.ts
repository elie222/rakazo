import type { BillingCancellationReason, ByokTier } from "@rakazo/contracts";
import type { AdapterDescriptor } from "./types.js";

/** A seat write must fit inside the lease time reserved for each provider attempt. */
export const BILLING_REQUEST_TIMEOUT_MS = 30_000;

/** Provider-neutral subscription state. Vendor-specific states map onto these. */
export type BillingSubscriptionStatus =
  | "trialing"
  | "active"
  | "incomplete"
  /** No access; the subscription resumes from the billing portal, so a new checkout would double-bill. */
  | "past_due"
  | "unpaid"
  | "paused"
  | "canceled";

export interface BillingTrialCard {
  customerId: string;
  subscriptionId: string;
  fingerprint?: string;
}

export interface BillingPrice {
  /** Minor currency units, e.g. cents. */
  amount: number;
  currency: string;
  interval: "day" | "week" | "month" | "year";
  intervalCount: number;
}

export interface BillingCreditPurchase {
  /** Stable provider payment identity, including any subsequent refund adjustment. */
  id: string;
  /** Paid net of refunds and lost disputes; a reduction is final. */
  amountCents: number;
  /** Part of `amountCents` an open payment dispute holds back; it returns if the dispute is won. */
  disputedCents?: number;
  /** Subscription service-period end; absent for non-expiring top-ups. */
  expiresAt?: string;
}

export interface BillingPlanPayment {
  invoiceId: string;
  /** Paid before tax, in the currency's minor units. */
  amountCents: number;
  /** Lowercase ISO 4217 code. */
  currency: string;
  createdAt: Date;
  /** Every payment on it refunded in full, or lost to a dispute. */
  reversed: boolean;
}

export interface BillingInvoiceRefund {
  invoiceId: string;
  /** The number on the customer's receipt; null when the provider gave the invoice none. */
  invoiceNumber: string | null;
  /** When the invoice was created, as an ISO timestamp. */
  createdAt: string;
  /** The id the provider's credit purchases list the invoice's payment under; read on a preview. */
  creditPurchaseId: string;
  amountMinor: number;
  currency: string;
  state: "refundable" | "pending" | "succeeded";
  refundId?: string;
  /** What the refund returns, once there is one; it can be less than the charge. */
  refundedMinor?: number;
}

export interface BillingCreditCheckoutRequest {
  customerId: string;
  amountCents: number;
  monthly: boolean;
  successUrl: string;
  cancelUrl: string;
}

export interface BillingByokCheckoutRequest extends Omit<BillingCreditCheckoutRequest, "monthly"> {
  /** How often `amountCents` bills; monthly when omitted. */
  interval?: "month" | "year";
  /** Standard when omitted. */
  tier?: ByokTier;
  /** Omitted when the customer has already used its trial. */
  trialDays?: number;
}

/** Full subscription state for one billing customer, re-fetched from the provider on every sync. */
export interface BillingSubscriptionSnapshot {
  creditAmountCents?: number;
  subscriptionId: string;
  subscriptionItemId: string;
  priceId: string;
  status: BillingSubscriptionStatus;
  seats: number;
  trialEndsAt: Date | null;
  /** Start of the period being billed, or of the trial while one runs. */
  currentPeriodStartsAt: Date | null;
  currentPeriodEndsAt: Date | null;
  cancelAtPeriodEnd: boolean;
  endedAt: Date | null;
  /**
   * When the latest invoice was settled, if it billed anything: a trial's free invoice is no
   * payment. For a subscription that no longer grants access, its first paid invoice counts too.
   */
  paidAt?: Date;
  /** The flat own-key plan, which grants access without credits. */
  byokPlan?: boolean;
  /** What the own-key plan bills each period, which stays at the price it was bought at. */
  byokPriceCents?: number;
  /** The own-key plan's billing period. */
  byokInterval?: "month" | "year";
  /** The own-key plan's tier, which the provider reports with the plan. */
  byokTier?: ByokTier;
  /** Stable identity of the subscription's card across customers, when the provider has one. */
  cardFingerprint?: string;
  /** Lowercase card network brand (e.g. `visa`, `mastercard`), when the provider reports one. */
  cardBrand?: string;
  /** Lowercase card funding type (e.g. `credit`, `debit`, `prepaid`), when reported. */
  cardFunding?: string;
  /** Two-letter uppercase ISO card issuer country code, when reported. */
  cardCountry?: string;
  cancellationReason?: BillingCancellationReason;
  cancellationComment?: string;
}

/** One own-key plan: its tier, how often it bills, and what it bills each period. */
export interface BillingByokPlan {
  tier: ByokTier;
  interval: "month" | "year";
  amountCents: number;
}

export interface BillingCheckoutRequest {
  customerId: string;
  seats: number;
  /** Omitted when the customer has already used its trial. */
  trialDays?: number;
  successUrl: string;
  cancelUrl: string;
}

/** A purchase in an app store's own checkout, read back from the store. */
export interface StorePurchase {
  /** The account id the app set when it launched the purchase; null when it set none. */
  accountId: string | null;
  /** The purchase this one replaces, such as the plan before a change. */
  linkedPurchaseToken: string | null;
  /** The store refunds a purchase left unacknowledged for a few days. */
  acknowledged: boolean;
  /** Its own-key plan, with a non-secret subscription id; null for any other product. */
  snapshot: BillingSubscriptionSnapshot | null;
}

/**
 * An app store's subscription billing: the store runs checkout in the app, which sends the
 * purchase token here. Sync is pull-based: a notification only names the purchase to re-read.
 */
export interface StoreBillingProvider {
  describe(): AdapterDescriptor<{ store: "google-play" | "app-store" }>;
  /** Whether this store issued the token. */
  ownsToken(purchaseToken: string): boolean;
  /** Null when the store does not know the token. */
  readPurchase(purchaseToken: string): Promise<StorePurchase | null>;
  /** Keeps the purchase; idempotent. */
  acknowledge(purchaseToken: string): Promise<void>;
  /**
   * Stops renewal; access lasts to the end of the paid period. Absent when only the subscriber
   * can cancel, in the store.
   */
  cancel?(purchaseToken: string): Promise<void>;
  /** The store's own page for managing the subscription. */
  manageUrl(): string;
  /**
   * Authenticates a pushed store notification. `null` means it is not authentic; `ignored`
   * means it names no subscription to re-read.
   */
  parseNotification(
    raw: string,
    headers: Headers,
  ): Promise<{ purchaseToken: string } | "ignored" | null>;
}
