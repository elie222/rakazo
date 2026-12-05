import type { BillingSubscriptionSnapshot } from "@rakazo/adapter-kit";
import type { AnalyticsTrialOutcome } from "@rakazo/contracts";
import type { BillingAccount } from "@rakazo/db";
import { needsBillingPortal } from "@rakazo/db";

/**
 * What this sync says about a trial, once that is known: how it ended, or `recovered` when a
 * trial that ended on a failed first charge is paid later. Null while the trial runs or the
 * charge is still pending (a subscription turns active before its first charge is collected),
 * and for every later change, so each trial ends once and recovers at most once.
 */
export function trialOutcome(
  previous: Pick<BillingAccount, "status" | "trialEndsAt" | "paidAt">,
  live: Pick<BillingSubscriptionSnapshot, "status" | "paidAt">,
): AnalyticsTrialOutcome | "recovered" | null {
  const unpaidTrial = previous.trialEndsAt !== null && !previous.paidAt;
  if (unpaidTrial && needsBillingPortal(previous.status)) return live.paidAt ? "recovered" : null;
  if (previous.status !== "trialing" && !(unpaidTrial && previous.status === "active")) return null;
  if (live.paidAt) return "paid";
  if (live.status === "trialing" || live.status === "active") return null;
  // The subscription waits for its charge to be paid, instead of having stopped.
  return needsBillingPortal(live.status) || live.status === "incomplete"
    ? "payment_failed"
    : "cancelled";
}
