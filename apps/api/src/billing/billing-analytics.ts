import type { BillingSubscriptionSnapshot, ProductAnalytics } from "@rakazo/adapter-kit";
import type { BillingAccount } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { planTerms, subscriptionStarted } from "./byok-terms.js";
import { trialOutcome } from "./trial-outcome.js";

interface BillingAnalyticsDeps {
  analytics?: ProductAnalytics;
  ownerUserId: (organizationId: string) => Promise<string | undefined>;
}

export async function reportBillingCancellation(
  deps: BillingAnalyticsDeps,
  previous: BillingAccount,
  live: BillingSubscriptionSnapshot,
  billingProvider?: string,
) {
  const { analytics } = deps;
  if (
    !analytics ||
    !(live.cancellationReason || live.cancellationComment) ||
    (live.cancellationReason === (previous.cancellationReason ?? undefined) &&
      live.cancellationComment === (previous.cancellationComment ?? undefined))
  )
    return;
  const owner = await deps.ownerUserId(previous.organizationId);
  if (!owner) return;
  analytics.capture(owner, {
    name: "subscription_cancel_feedback",
    billingCustomerId: previous.customerId,
    ...(billingProvider ? { billingProvider } : {}),
    ...(live.cancellationReason ? { reason: live.cancellationReason } : {}),
    commented: Boolean(live.cancellationComment),
  });
  analytics.setPersonProperties(owner, { billingCustomerId: previous.customerId });
}

/**
 * Reports a new subscription, how its trial ended, or a failed first charge paid later, when a
 * sync records it. A trial's charge is collected after the subscription turns active, so the
 * trial ends for reporting once that charge is paid or the subscription stops being active.
 * Concurrent syncs can both see the change, so each event carries the subscription and a time
 * from its snapshot, which the analytics provider deduplicates on.
 */
export async function reportBillingPlanChange(
  deps: BillingAnalyticsDeps,
  previous: BillingAccount,
  live: BillingSubscriptionSnapshot,
  paymentDate?: (subscriptionId: string) => Promise<Date | null>,
  billingProvider?: string,
) {
  const { analytics } = deps;
  const same = live.subscriptionId === previous.subscriptionId;
  const started = subscriptionStarted(previous, live);
  const outcome = same ? trialOutcome(previous, live) : null;
  const firstPaidAt = previous.paidAt ? null : live.paidAt;
  const terms = planTerms(live);
  if (!analytics || !terms || !(started || outcome || firstPaidAt)) return;
  const owner = await deps.ownerUserId(previous.organizationId);
  if (!owner) return;
  const billing = {
    ...terms,
    ...(billingProvider ? { billingProvider } : {}),
    billingCustomerId: previous.customerId,
  };
  const id = live.subscriptionId;
  if (firstPaidAt) {
    const firstPaymentAt = paymentDate
      ? await bestEffort("first subscription payment date", paymentDate(id))
      : firstPaidAt;
    analytics.capture(
      owner,
      {
        name: "subscription_first_paid",
        ...billing,
        ...(firstPaymentAt ? {} : { paymentDateEstimated: true }),
      },
      { id: previous.organizationId, at: firstPaymentAt ?? firstPaidAt },
    );
  }
  if (started)
    analytics.capture(
      owner,
      { name: "subscription_started", ...billing, trial: live.status === "trialing" },
      { id, at: live.currentPeriodStartsAt ?? new Date() },
    );
  else if (outcome === "recovered")
    analytics.capture(
      owner,
      { name: "payment_recovered", ...billing },
      { id, at: live.paidAt ?? new Date() },
    );
  else if (outcome)
    analytics.capture(
      owner,
      { name: "trial_ended", ...billing, converted: outcome === "paid", outcome },
      { id, at: live.trialEndsAt ?? new Date() },
    );
  analytics.setPersonProperties(owner, { billingCustomerId: previous.customerId });
}
