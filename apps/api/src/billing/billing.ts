import type {
  BillingPrice,
  BillingProvider,
  BillingSubscriptionSnapshot,
  MediaGenerationProvider,
  PartnerProgram,
  ProductAnalytics,
  RealtimeFanout,
  SandboxProvider,
  StoreBillingProvider,
} from "@rakazo/adapter-kit";
import { BillingCheckoutCompletedError, BillingCustomerNotFoundError } from "@rakazo/adapter-kit";
import type { Experiments } from "@rakazo/adapters";
import {
  sandboxDisplayedHourMicros,
  sandboxHoursLeft,
  sandboxKindCapabilities,
} from "@rakazo/adapters";
import type {
  Actor,
  BillingClient,
  BillingStatus,
  ByokInterval,
  ByokTier,
} from "@rakazo/contracts";
import { INVITED_TRIAL_WEEKS, TRIAL_DAYS, usdToCredits } from "@rakazo/contracts";
import { ClientError, retry } from "@rakazo/core";
import type { BillingAccount, PrismaClient } from "@rakazo/db";
import {
  activeFreeByokTier,
  billingAccountForOrganization,
  byokFreeUntil,
  byokPlanFree,
  byokTierPriceCents,
  computerHourPriceMicros,
  createBillingAccount,
  creditAccount,
  evictReadCache,
  expireModelCredits,
  fundableComputerAllowance,
  hasBillingAccess,
  hasModelAccess,
  holdsUnspentCreditGrant,
  includedKindLimits,
  isUnifiedPlanPrice,
  MICROS_PER_DOLLAR,
  monthlyCreditUsage,
  needsBillingPortal,
  organizationForMember,
  organizationOwnerHadTrial,
  organizationOwnerId,
  organizationSeatCount,
  publishOrganizationChange,
  releaseByokTrialCheckout,
  releaseByokTrialCheckouts,
  replaceBillingCustomer,
  reserveByokTrialCheckout,
  syncBillingSnapshot,
  syncCreditPurchases,
  unexpiredCreditAccount,
  unexpiredCreditBalance,
  usedUpKindLimits,
} from "@rakazo/db";
import { bestEffort, getLogger, runWithLogContext } from "@rakazo/logging";
import { applyAccessGrants, grantCreditCode } from "../auth/access-grants.js";
import type { ScheduleLifecycleEmail } from "../email/lifecycle-email.js";
import { activateByokPlan } from "./activate-byok-plan.js";
import { notifyCreditsAdded, refreshOrganizationCredits } from "./billing-credits-refresh.js";
import * as err from "./billing-errors.js";
import type { BillingService } from "./billing-service.js";
import type { BlockedTrialCardRule } from "./blocked-trial-cards.js";
import { loadAllowedSubscription } from "./blocked-trial-cards.js";
import { createByokPlanChanger } from "./byok-plan-changes.js";
import {
  byokTierOffers,
  byokTrialAvailable,
  planAtTier,
  planTerms,
  renewedPlan,
  subscribedByokPrice,
  subscriptionStarted,
  yearlyPlan,
} from "./byok-terms.js";
import { trialCheckoutOpened } from "./checkout-emails.js";
import type { UnderLease } from "./checkout-lease.js";
import { withCheckoutLease } from "./checkout-lease.js";
import { createComputerSizes, readComputerUsage } from "./computer-usage.js";
import { assertCreditAmountOffered, creditAmountsFor } from "./credit-amounts.js";
import { reportCreditsConnected } from "./credits-connected.js";
import { changeMonthlyCreditAmount } from "./monthly-credits.js";
import { createPartnerSales } from "./partner-sales.js";
import { schedulePlanEndedEmail, schedulePlanStartEmails } from "./plan-start-emails.js";
import { createReferrals } from "./referrals.js";
import { createSeatReconciliation } from "./seat-count.js";
import { createStoreBilling, departingAccounts, storeCheckoutOpen } from "./store-billing.js";
import { trialOutcome } from "./trial-outcome.js";

export { TRIAL_DAYS };
export const INVITED_TRIAL_DAYS = INVITED_TRIAL_WEEKS * 7;
const PRICE_CACHE_MS = 60 * 60 * 1000;

/** Stripe returns here after checkout; served by the API through the web origin. */
export const BILLING_RETURN_PATH = "/api/v1/billing/return";

export type { BillingService } from "./billing-service.js";

export function createBillingService(deps: {
  prisma: PrismaClient;
  provider: BillingProvider;
  stores?: StoreBillingProvider[];
  seatBackups?: boolean;
  /** Prices computer time; without it no computer time is shown. */
  sandbox?: SandboxProvider;
  /** The deployment's hosted media provider; without one no media balance is shown. */
  mediaGeneration?: MediaGenerationProvider;
  realtime?: RealtimeFanout;
  managedModelsAvailable?: boolean;
  /** The session cookie lives on the web origin, which also proxies /api to this server. */
  webOrigin: string;
  analytics?: ProductAnalytics;
  experiments?: Experiments;
  partnerProgram?: PartnerProgram;
  scheduleLifecycleEmail?: ScheduleLifecycleEmail;
  blockedTrialCards?: readonly BlockedTrialCardRule[];
  onCreditsAdded?: (organizationId: string) => Promise<void> | void;
}): BillingService {
  const { prisma, provider } = deps;
  const appUrl = `${deps.webOrigin}/app`;
  const returnUrl = `${deps.webOrigin}${BILLING_RETURN_PATH}`;
  const nativeReturnUrl = (client: BillingClient, checkout?: "success" | "cancel") => {
    // Electron opens the system browser. It may be signed out or signed in as someone else.
    if (client === "desktop")
      return `${deps.webOrigin}/integrations/callback${checkout ? `?checkout=${checkout}` : ""}`;
    return client ? `${returnUrl}?client=${client}` : null;
  };
  const modelCredits = provider.describe().capabilities.modelCredits === true;
  const referrals = createReferrals(deps);
  const partnerSales = createPartnerSales({ ...deps, program: deps.partnerProgram });
  const supportsComputerSizing = () =>
    deps.sandbox && sandboxKindCapabilities(deps.sandbox.describe().id).sizedUsage === true;
  let cachedPrice: { value: BillingPrice; expiresAt: number } | undefined;

  async function price(): Promise<BillingPrice | null> {
    if (cachedPrice && cachedPrice.expiresAt > Date.now()) return cachedPrice.value;
    try {
      const value = await provider.getPrice();
      cachedPrice = { value, expiresAt: Date.now() + PRICE_CACHE_MS };
      return value;
    } catch (error) {
      getLogger().error("billing price lookup failed", error);
      return null;
    }
  }

  async function organization(actor: Actor) {
    const found = await organizationForMember(prisma, actor);
    if (!found) throw new err.BillingAccessDeniedError();
    return found;
  }

  async function managedOrganization(actor: Actor) {
    const found = await organization(actor);
    if (!found.isOwner) throw new err.BillingAccessDeniedError();
    // Deletion cancels billing once, so nothing may start a charge after it claims the org.
    if (await organizationBeingDeleted(found.organizationId))
      throw new err.OrganizationDeletingBillingError();
    return found;
  }

  async function organizationBeingDeleted(organizationId: string) {
    const deleting = await prisma.space.findFirst({
      where: { organizationId, isDefault: true, deletingAt: { not: null } },
      select: { id: true },
    });
    return deleting !== null;
  }

  async function sync(customerId: string): Promise<void> {
    await pull(customerId);
    await bestEffort("seat count after a billing change", reconcileSeats({ customerId }));
  }

  const asSystemClient = <T>(work: () => Promise<T>) =>
    runWithLogContext({ "client.os": undefined, "client.app_version": undefined }, work);
  const pull = (customerId: string) => asSystemClient(() => pullSnapshot(customerId));
  const { reconcileSeats, drainSeatUpdates } = createSeatReconciliation(
    prisma,
    provider,
    pull,
    deps.seatBackups,
  );

  async function pullSnapshot(customerId: string): Promise<void> {
    const account = modelCredits
      ? await prisma.billingAccount.findUnique({ where: { customerId } })
      : null;
    if (modelCredits && provider.listCreditPurchases) {
      if (account) {
        const listCreditPurchases = provider.listCreditPurchases.bind(provider);
        const added = await syncCreditPurchases(prisma, account.organizationId, () =>
          listCreditPurchases(customerId),
        );
        const funded = { organizationId: account.organizationId, balanceMicros: { gt: 0n } };
        const data = { mode: "credits", pendingCreditCheckout: false };
        const first = await prisma.modelCreditAccount.updateMany({
          where: { ...funded, mode: null },
          data,
        });
        if (added) {
          await prisma.modelCreditAccount.updateMany({
            where: { ...funded, pendingCreditCheckout: true },
            data,
          });
          await notifyCreditsAdded(account.organizationId, deps.onCreditsAdded);
        }
        if (first.count > 0)
          await bestEffort(
            "credits connect analytics",
            reportCreditsConnected(prisma, deps.analytics, account.organizationId),
          );
      }
    }
    if (account?.storePurchaseToken) return;
    const result = await syncBillingSnapshot(prisma, customerId, () =>
      loadAllowedSubscription(provider, customerId, deps.blockedTrialCards),
    );
    if (!result) {
      getLogger().warn("billing sync for unknown customer", { "billing.customer_id": customerId });
      return;
    }
    const { previous, snapshot: live, applied } = result;
    if (applied && previous.seats !== (live?.seats ?? null))
      await publishOrganizationChange(prisma, deps.realtime, previous.organizationId);
    if (live) await reportSync(previous, live, provider.firstPaymentAt?.bind(provider));
    if (live && hasBillingAccess(live.status)) {
      await activatePlan(previous, live);
      if (live.paidAt) await referrals.settle(previous.organizationId, live.cardFingerprint);
    }
    if (!modelCredits || !live) return;
    // Monthly credits include the own-key plan, even when they will not renew, and a free plan
    // bills nothing.
    if (
      provider.endByokPlans &&
      hasBillingAccess(live.status) &&
      (live.creditAmountCents || (byokPlanFree() && live.byokPlan && !live.cancelAtPeriodEnd))
    )
      await provider.endByokPlans(customerId);
  }

  async function activatePlan(previous: BillingAccount, live: BillingSubscriptionSnapshot) {
    if (modelCredits && live.byokPlan) await activateByokPlan(deps, previous, live);
    if (subscriptionStarted(previous, live))
      await schedulePlanStartEmails(
        { schedule: deps.scheduleLifecycleEmail, modelCredits, ownerUserId },
        previous.organizationId,
        live,
      );
  }

  /** Measurement never decides whether a paid plan activates. */
  async function reportSync(
    previous: BillingAccount,
    live: BillingSubscriptionSnapshot,
    paymentDate?: (subscriptionId: string) => Promise<Date | null>,
  ) {
    await bestEffort(
      "billing analytics",
      reportCancellation(previous, live).then(() => reportPlanChange(previous, live, paymentDate)),
    );
    await schedulePlanEndedEmail(
      { schedule: deps.scheduleLifecycleEmail, ownerUserId },
      previous,
      live,
    );
  }

  async function reportCancellation(previous: BillingAccount, live: BillingSubscriptionSnapshot) {
    const { analytics } = deps;
    if (
      !analytics ||
      !(live.cancellationReason || live.cancellationComment) ||
      (live.cancellationReason === (previous.cancellationReason ?? undefined) &&
        live.cancellationComment === (previous.cancellationComment ?? undefined))
    )
      return;
    const owner = await ownerUserId(previous.organizationId);
    if (!owner) return;
    analytics.capture(owner, {
      name: "subscription_cancel_feedback",
      billingCustomerId: previous.customerId,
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
  async function reportPlanChange(
    previous: BillingAccount,
    live: BillingSubscriptionSnapshot,
    paymentDate?: (subscriptionId: string) => Promise<Date | null>,
  ) {
    const { analytics } = deps;
    const same = live.subscriptionId === previous.subscriptionId;
    const started = subscriptionStarted(previous, live);
    const outcome = same ? trialOutcome(previous, live) : null;
    const firstPaidAt = previous.paidAt ? null : live.paidAt;
    const terms = planTerms(live);
    if (!analytics || !terms || !(started || outcome || firstPaidAt)) return;
    const owner = await ownerUserId(previous.organizationId);
    if (!owner) return;
    const billing = { ...terms, billingCustomerId: previous.customerId };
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

  function ownerUserId(organizationId: string) {
    return organizationOwnerId(prisma, organizationId);
  }

  async function cancel(organizationId: string, expectedCustomerId?: string) {
    // Holds the organization's checkout lease, so a checkout still opening finishes first and
    // the session it leaves is expired here instead of outliving the cancellation. The account
    // is read under the lease: that checkout may have replaced its customer.
    await withCheckoutLease(prisma, organizationId, async (underLease) => {
      const account = await billingAccountForOrganization(prisma, organizationId);
      if (expectedCustomerId && account?.customerId !== expectedCustomerId)
        throw new ClientError(
          "CONFLICT",
          "The billing account changed. Preview the cancellation again.",
        );
      if (!account) return;
      if (account.storePurchaseToken) {
        const token = account.storePurchaseToken;
        // Only the subscriber can cancel with some stores; the deletion dialogs say so.
        await storeFor(token).cancel?.(token);
      }
      await provider.cancelCustomerSubscriptions(account.customerId);
      // A checkout may have completed before expiration. Sync the resulting subscription before
      // releasing the hold, so another organization cannot offer that owner a second trial.
      await sync(account.customerId);
      await underLease((tx) => releaseByokTrialCheckouts(tx, organizationId));
    });
  }

  async function newCustomer(actor: Actor, organizationId: string) {
    return (await provider.createCustomer({ email: actor.email, organizationId })).customerId;
  }

  /** Runs `call`; if the provider deleted the customer, swaps in a new one and runs it again. */
  async function withLiveCustomer<T>(
    actor: Actor,
    account: BillingAccount,
    call: (customerId: string) => Promise<T>,
  ): Promise<T> {
    try {
      return await call(account.customerId);
    } catch (error) {
      if (!(error instanceof BillingCustomerNotFoundError)) throw error;
      const replaced = await replaceBillingCustomer(prisma, {
        organizationId: account.organizationId,
        previousCustomerId: account.customerId,
        customerId: await newCustomer(actor, account.organizationId),
      });
      return call(replaced.customerId);
    }
  }

  /** Opens a checkout, one per organization at a time across API instances. */
  async function openCheckout(
    actor: Actor,
    account: BillingAccount,
    call: (customerId: string, underLease: UnderLease) => Promise<{ id: string; url: string }>,
  ) {
    // Opening another recurring checkout expires the old one.
    const session = await withCheckoutLease(
      prisma,
      account.organizationId,
      async (underLease) => {
        // The entry check ran before this request waited for the lease, and a deletion's
        // cancellation holds the same lease: re-check, so no session opens that the
        // cancellation cannot see and the organization cannot outlive.
        if (await organizationBeingDeleted(account.organizationId))
          throw new err.OrganizationDeletingBillingError();
        const latest = await billingAccountForOrganization(prisma, account.organizationId);
        if (latest && (latest.storePurchaseToken || storeCheckoutOpen(latest)))
          throw new ClientError("CONFLICT", "Finish managing your subscription in the app store.");
        return withLiveCustomer(actor, account, (customerId) => call(customerId, underLease));
      },
      // A cancellation that took the lease over may have run before this session existed, so
      // it would stay payable after the cancellation.
      (late) =>
        bestEffort(
          "expire late checkout",
          retry(() => provider.expireCheckout(late.id), { attempts: 3 }),
        ),
    );
    return { url: session.url };
  }

  async function trialDays(organizationId: string) {
    return (await referrals.invited(organizationId)) ? INVITED_TRIAL_DAYS : TRIAL_DAYS;
  }

  async function billingAccountFor(actor: Actor, organizationId: string) {
    return (
      (await billingAccountForOrganization(prisma, organizationId)) ??
      createBillingAccount(prisma, {
        organizationId,
        customerId: await newCustomer(actor, organizationId),
      })
    );
  }

  async function byokCheckout(
    actor: Actor,
    organizationId: string,
    client: BillingClient,
    interval: ByokInterval = "month",
    tier: ByokTier = "standard",
  ) {
    const amountCents = byokTierPriceCents(tier, interval);
    if (amountCents === null || !provider.createByokCheckout)
      throw new err.BillingFeatureUnavailableError();
    const [account, credits, days, hadTrial] = await Promise.all([
      billingAccountFor(actor, organizationId),
      creditAccount(prisma, organizationId),
      trialDays(organizationId),
      organizationOwnerHadTrial(prisma, organizationId, "byok"),
    ]);
    try {
      const session = await openCheckout(actor, account, async (customerId, underLease) => {
        // Expire the open sessions first: once none is payable none holds the trial, so a
        // failure after this step gives this attempt's hold back in full. A failure while
        // expiring keeps the earlier hold, since its session may still be payable.
        await provider.expireOpenCheckouts(customerId);
        // A session paid before it could be expired leaves a subscription whose webhook may
        // not have arrived: record it, using up the owners' trial, while the earlier hold
        // still protects it. A failed sync keeps that hold.
        await sync(customerId);
        // One trial per owner: the sync can outlast the lease, after which a newer request
        // may hold a newer session's hold, so release and reserve only while the lease is
        // still this request's and its row stays locked.
        const hold = await underLease(async (tx) => {
          await releaseByokTrialCheckouts(tx, organizationId);
          return byokTrialAvailable(account, credits, hadTrial)
            ? reserveByokTrialCheckout(tx, organizationId)
            : null;
        });
        let session: { id: string; url: string };
        try {
          session = await provider.createByokCheckout!({
            customerId,
            amountCents,
            interval,
            tier,
            ...(hold ? { trialDays: days } : {}),
            successUrl: nativeReturnUrl(client, "success") ?? returnUrl,
            cancelUrl: nativeReturnUrl(client, "cancel") ?? appUrl,
          });
        } catch (error) {
          // No session came out of this attempt, so its hold goes back; a newer payable
          // session's hold keeps its own expiry and survives.
          if (hold && !(error instanceof BillingCheckoutCompletedError))
            await releaseByokTrialCheckout(prisma, organizationId, hold);
          throw error;
        }
        // The session starts expiring at its creation, so the hold lasts from there too. A
        // failure here must not give the hold back: the session exists and stays payable.
        if (hold) await trialCheckoutOpened(deps, organizationId, actor.userId, hold);
        return session;
      });
      deps.analytics?.capture(actor.userId, {
        name: "checkout_opened",
        plan: "own_key",
        tier,
        interval,
        amountCents,
      });
      return session;
    } catch (error) {
      if (!(error instanceof BillingCheckoutCompletedError)) throw error;
      await sync(account.customerId);
      throw new err.ExistingSubscriptionBillingError();
    }
  }

  const { stores, storeFor, storeCancelRequired, ...storeBilling } = createStoreBilling({
    ...deps,
    managedOrganization,
    organizationBeingDeleted,
    billingAccountFor,
    activatePlan,
    reportSync,
    sync,
  });
  const changeByokPlan = createByokPlanChanger({
    prisma,
    provider,
    managedOrganization,
    sync,
  });

  return {
    modelCreditsEnabled: modelCredits,
    referralsEnabled: referrals.enabled,
    ...storeBilling,
    async selectFunding(actor, funding, client, interval, tier) {
      const { organizationId } = await managedOrganization(actor);
      // Choosing credits must see the balance left after any lapsed monthly credits expire.
      if (funding === "credits") await expireModelCredits(prisma, organizationId);
      const account = await creditAccount(prisma, organizationId);
      const subscription = await billingAccountForOrganization(prisma, organizationId);
      const subscribed = subscribedByokPrice(subscription);
      const unified =
        hasBillingAccess(subscription?.status ?? null) &&
        !subscription?.creditAmountCents &&
        Boolean(
          subscribed && isUnifiedPlanPrice(subscribed.tier, subscribed.interval, subscribed.cents),
        );
      // Until checkout funds the account, keep the current plan and any pending checkout.
      // Unified plans already include AI usage alongside own keys under `byok` mode.
      if (funding === "credits" && (account.balanceMicros <= 0n || unified)) return { ok: true };
      if (
        funding === "byok" &&
        subscription?.creditAmountCents &&
        !subscription.cancelAtPeriodEnd &&
        !["canceled", "incomplete_expired"].includes(subscription.status ?? "")
      )
        throw new err.BillingConflictError(
          "Cancel monthly credits in Billing before switching to your API key.",
        );
      // An unpaid own-key choice keeps the current funding until checkout completes.
      if (
        funding === "byok" &&
        !hasModelAccess({ ...account, mode: "byok" }, subscription?.status ?? null)
      )
        return { ok: true, ...(await byokCheckout(actor, organizationId, client, interval, tier)) };
      await prisma.modelCreditAccount.update({
        where: { organizationId },
        data: {
          mode: funding,
          pendingCreditCheckout: false,
        },
      });
      return { ok: true };
    },

    async purchaseCredits(actor, { client, ...input }) {
      if (!modelCredits || !provider.createCreditCheckout)
        throw new err.BillingFeatureUnavailableError();
      if (deps.managedModelsAvailable === false) throw new err.ManagedModelsUnavailableError();
      const { organizationId } = await managedOrganization(actor);
      await assertCreditAmountOffered(prisma, organizationId, input.amountCents);
      const account = await billingAccountFor(actor, organizationId);
      await creditAccount(prisma, organizationId);
      try {
        const checkout = await openCheckout(actor, account, (customerId) =>
          provider.createCreditCheckout!({
            customerId,
            ...input,
            successUrl: nativeReturnUrl(client, "success") ?? returnUrl,
            cancelUrl: nativeReturnUrl(client, "cancel") ?? `${appUrl}?billing=canceled`,
          }),
        );
        await prisma.modelCreditAccount.update({
          where: { organizationId },
          data: { pendingCreditCheckout: true },
        });
        if (input.monthly)
          deps.analytics?.capture(actor.userId, {
            name: "checkout_opened",
            plan: "credits",
            interval: "month",
            amountCents: input.amountCents,
          });
        return checkout;
      } catch (error) {
        if (error instanceof BillingCheckoutCompletedError)
          throw new err.ExistingSubscriptionBillingError();
        throw error;
      }
    },

    async setMonthlyCredits(actor, amountCents, expectedAmountCents) {
      if (!modelCredits) throw new err.BillingFeatureUnavailableError();
      await changeMonthlyCreditAmount({ prisma, provider, managedOrganization, sync }, actor, {
        amountCents,
        expectedAmountCents,
      });
      return { ok: true };
    },

    async computerUsage(actor) {
      const { organizationId, isOwner } = await organization(actor);
      if (!isOwner) throw new err.BillingAccessDeniedError();
      if (!modelCredits || !deps.sandbox) return { computers: [], otherHours: 0 };
      return readComputerUsage(prisma, deps.sandbox, organizationId, actor.spaceId);
    },

    ...createComputerSizes({
      prisma,
      realtime: deps.realtime,
      sizable: () => modelCredits && supportsComputerSizing() === true,
      organization,
      managedOrganization,
    }),

    async modelFundingAccess(actor) {
      if (!modelCredits) {
        return { creditsAvailable: false, creditPurchasesEnabled: false };
      }
      const { organizationId, isOwner } = await organization(actor);
      const [granted, initialCredits] = await Promise.all([
        isOwner
          ? applyAccessGrants(prisma, { ...actor, organizationId }).catch((error) => {
              getLogger().error("access grant failed", error);
              return false;
            })
          : false,
        unexpiredCreditBalance(prisma, organizationId),
      ]);
      if (granted) {
        evictReadCache(prisma, `memberBillingSummary:${actor.spaceId}:${actor.userId}`);
      }
      const credits = granted
        ? await unexpiredCreditBalance(prisma, organizationId)
        : initialCredits;
      const funded = credits.balanceMicros > 0n;
      return {
        creditsAvailable: credits.mode === "credits" || funded,
        starterCredits:
          funded &&
          credits.mode === "byok" &&
          (await holdsUnspentCreditGrant(prisma, organizationId)),
        creditPurchasesEnabled: deps.managedModelsAvailable ?? true,
      };
    },

    async status(actor) {
      if (modelCredits) {
        const { organizationId, isOwner } = await organization(actor);
        await refreshOrganizationCredits(prisma, actor, organizationId, {
          isOwner,
          managedModelsAvailable: deps.managedModelsAvailable,
          onCreditsAdded: deps.onCreditsAdded,
        });
        const sized = supportsComputerSizing();
        const media = deps.mediaGeneration;
        const hourMicros = deps.sandbox
          ? sandboxDisplayedHourMicros(deps.sandbox)
          : (computerHourPriceMicros(undefined) ?? 0);
        const [
          credits,
          account,
          computerAllowance,
          mediaLimits,
          days,
          hadTrial,
          usage,
          amounts,
          usedUpKinds,
        ] = await Promise.all([
          unexpiredCreditAccount(prisma, organizationId),
          billingAccountForOrganization(prisma, organizationId),
          deps.sandbox && hourMicros > 0
            ? fundableComputerAllowance(prisma, organizationId, actor.userId)
            : null,
          media && (media.prices.imageMicros > 0 || media.prices.videoMicros > 0)
            ? includedKindLimits(prisma, organizationId, ["image", "video"])
            : [],
          trialDays(organizationId),
          organizationOwnerHadTrial(prisma, organizationId, "byok"),
          monthlyCreditUsage(prisma, organizationId),
          creditAmountsFor(prisma, organizationId),
          usedUpKindLimits(prisma, organizationId),
        ]);
        const now = new Date();
        const mediaLimit = mediaLimits.reduce((sum, limit) => sum + limit.limitMicros, 0n);
        const mediaLeft = mediaLimits.reduce((sum, limit) => sum + limit.leftMicros, 0n);
        const subscriptionStatus = account?.status ?? null;
        const canChange = isOwner && !account?.storePurchaseToken;
        const buyableStores =
          canChange &&
          !hasBillingAccess(subscriptionStatus) &&
          !needsBillingPortal(subscriptionStatus)
            ? stores.map((store) => store.describe().capabilities.store)
            : [];
        const free = activeFreeByokTier(credits, subscriptionStatus, now);
        const freeAccessUntil = byokFreeUntil(credits, now);
        const freeUntil =
          credits.mode === "byok" &&
          !byokPlanFree() &&
          !hasBillingAccess(subscriptionStatus) &&
          !needsBillingPortal(subscriptionStatus)
            ? freeAccessUntil
            : null;
        const access = hasModelAccess(credits, subscriptionStatus, now);
        const freePeriodEnded =
          !access && !account?.subscribedAt && credits.byokFreeUntil !== null && !freeAccessUntil;
        const subscribed = subscribedByokPrice(account);
        const tier = free?.tier ?? subscribed?.tier ?? "standard";
        const unified =
          !account?.creditAmountCents &&
          Boolean(
            subscribed &&
              isUnifiedPlanPrice(subscribed.tier, subscribed.interval, subscribed.cents),
          );
        const offers = byokTierOffers(Boolean(sized), hourMicros);
        const extraUsd = usage ? Number(usage.extraMicros) / MICROS_PER_DOLLAR : 0;
        const showPlanUsage =
          Boolean(usage) &&
          hasBillingAccess(subscriptionStatus) &&
          ((credits.mode === "credits" && Boolean(account?.creditAmountCents)) || unified);
        return {
          access,
          ...(account?.storePurchaseToken && {
            storeManaged: true as const,
            ...(storeCancelRequired(account) && { storeCancelRequired: true as const }),
          }),
          ...(buyableStores.includes("google-play") && { storeBilling: "google-play" as const }),
          ...(buyableStores.includes("app-store") && { appStoreBilling: true as const }),
          ...(freePeriodEnded && { freePeriodEnded: true as const }),
          ...(!access && account?.trialCardBlocked && { trialCardBlocked: true as const }),
          ...(unified && { unifiedPlan: true as const }),
          funding:
            credits.mode === "byok"
              ? "byok"
              : credits.balanceMicros > 0n || credits.mode === "credits"
                ? "credits"
                : null,
          balanceUsd: Number(credits.balanceMicros) / MICROS_PER_DOLLAR,
          monthlyAmountCents: account?.creditAmountCents ?? null,
          ...(showPlanUsage &&
            usage && {
              planUsage: {
                usedPercent: usage.usedPercent,
                resetsAt: usage.resetsAt.toISOString(),
                // Top-ups stay outside the meter, so what is left of them is shown beside it.
                extraUsd,
                extraCredits: usdToCredits(extraUsd),
              },
            }),
          ...(canChange &&
            provider.setMonthlyCredits && { canChangeMonthlyCredits: true as const }),
          creditPurchasesEnabled: deps.managedModelsAvailable ?? true,
          creditAmounts: amounts,
          byokPriceCents: free
            ? byokTierPriceCents(free.tier, "month")
            : byokPlanFree()
              ? null
              : (subscribed?.cents ?? byokTierPriceCents("standard", "month")),
          byokInterval: free ? "month" : (subscribed?.interval ?? "month"),
          byokAnnualPriceCents: byokTierPriceCents(tier, "year"),
          byokTier: tier,
          ...(canChange &&
            provider.changeByokPlan && {
              canChangeByokPlan: true as const,
              canRenewByokTrial: true as const,
            }),
          ...(offers.length ? { byokTiers: offers } : {}),
          byokFreeUntil: freeUntil?.toISOString() ?? null,
          canManage: isOwner,
          ...(canChange && provider.endTrial && { canEndTrial: true as const }),
          trialAvailable: !byokPlanFree() && byokTrialAvailable(account, credits, hadTrial),
          trialDays: days,
          state: (account?.status ?? "none") as BillingStatus["state"],
          price: account?.creditAmountCents
            ? {
                amount: account.creditAmountCents,
                currency: "usd",
                interval: "month" as const,
                intervalCount: 1,
              }
            : null,
          seats: 1,
          trialEndsAt: account?.trialEndsAt?.toISOString() ?? null,
          currentPeriodEndsAt: account?.currentPeriodEndsAt?.toISOString() ?? null,
          cancelAtPeriodEnd: account?.cancelAtPeriodEnd ?? false,
          hasCustomer: Boolean(account),
          computerHoursLeft: computerAllowance
            ? sandboxHoursLeft(Number(computerAllowance.fundsMicros), hourMicros)
            : null,
          ...(sized && { standardComputerHours: true as const }),
          computerHoursResetAt: computerAllowance?.resetsAt?.toISOString() ?? null,
          ...(mediaLimit > 0n && {
            media: {
              // A cent is 10,000 micros; a part-spent cent shows as spent.
              leftCents: Number(mediaLeft / 10_000n),
              limitCents: Number(mediaLimit / 10_000n),
            },
          }),
          ...(usedUpKinds.length > 0 && {
            usedUpKinds: usedUpKinds.map((entry) => ({
              kind: entry.kind,
              resetsAt: entry.resetsAt.toISOString(),
            })),
          }),
          referral: await referrals.status(organizationId, isOwner),
        };
      }
      const { organizationId, isOwner } = await organization(actor);
      const [account, currentPrice, days, hadTrial] = await Promise.all([
        billingAccountForOrganization(prisma, organizationId),
        price(),
        trialDays(organizationId),
        organizationOwnerHadTrial(prisma, organizationId, "managed"),
      ]);
      const status = account?.status ?? null;
      const access = hasBillingAccess(status);
      return {
        access,
        ...(!access && account?.trialCardBlocked && { trialCardBlocked: true as const }),
        canManage: isOwner,
        ...(isOwner && provider.endTrial && { canEndTrial: true as const }),
        trialAvailable: !account?.subscribedAt && !hadTrial,
        trialDays: days,
        state: (status ?? "none") as BillingStatus["state"],
        price: currentPrice,
        seats: account?.seats ?? (await organizationSeatCount(prisma, organizationId)),
        trialEndsAt: account?.trialEndsAt?.toISOString() ?? null,
        currentPeriodEndsAt: account?.currentPeriodEndsAt?.toISOString() ?? null,
        cancelAtPeriodEnd: account?.cancelAtPeriodEnd ?? false,
        hasCustomer: Boolean(account),
      };
    },

    async checkout(actor, client, interval, tier) {
      const { organizationId } = await managedOrganization(actor);
      if (modelCredits) return byokCheckout(actor, organizationId, client, interval, tier);
      let account = await billingAccountForOrganization(prisma, organizationId);
      if (account) {
        // Decide from the provider, not a snapshot a missed webhook may have left stale.
        await sync(account.customerId);
        account = await billingAccountForOrganization(prisma, organizationId);
      }
      if (hasBillingAccess(account?.status ?? null)) {
        throw new err.AlreadySubscribedError();
      }
      // The existing subscription resumes once paid; a new checkout would bill twice.
      if (needsBillingPortal(account?.status ?? null)) {
        throw new err.BillingConflictError("Resume the subscription in billing");
      }
      account ??= await createBillingAccount(prisma, {
        organizationId,
        customerId: await newCustomer(actor, organizationId),
      });
      const seats = await organizationSeatCount(prisma, organizationId);
      const trial =
        account.subscribedAt || (await organizationOwnerHadTrial(prisma, organizationId, "managed"))
          ? {}
          : { trialDays: await trialDays(organizationId) };
      try {
        return await openCheckout(actor, account, (customerId) =>
          provider.createCheckout({
            customerId,
            seats,
            ...trial,
            successUrl: nativeReturnUrl(client, "success") ?? returnUrl,
            cancelUrl: nativeReturnUrl(client, "cancel") ?? appUrl,
          }),
        );
      } catch (error) {
        if (!(error instanceof BillingCheckoutCompletedError)) throw error;
        await sync(account.customerId);
        throw new err.AlreadySubscribedError();
      }
    },

    async portal(actor, client) {
      const { organizationId } = await managedOrganization(actor);
      const account = await billingAccountForOrganization(prisma, organizationId);
      if (!account) throw new err.BillingAccountNotFoundError();
      if (account.storePurchaseToken)
        return { url: storeFor(account.storePurchaseToken).manageUrl() };
      return withLiveCustomer(actor, account, (customerId) =>
        provider.createPortal({
          customerId,
          returnUrl: nativeReturnUrl(client) ?? appUrl,
        }),
      );
    },

    async endTrial(actor) {
      const endTrial = provider.endTrial?.bind(provider);
      if (!endTrial) throw new err.BillingFeatureUnavailableError();
      const { organizationId } = await managedOrganization(actor);
      const account = await billingAccountForOrganization(prisma, organizationId);
      if (!account) throw new err.BillingAccountNotFoundError();
      if (account.storePurchaseToken)
        throw new ClientError("CONFLICT", "Manage your subscription in the app store.");
      await endTrial(account.customerId);
      await sync(account.customerId);
    },

    async switchToYearly(actor, quote) {
      await changeByokPlan(actor, yearlyPlan, { quote });
    },

    async changeTier(actor, tier, quote) {
      await changeByokPlan(actor, (from) => planAtTier(from, tier), { quote });
    },

    async renewTrial(actor, tier, interval, quote) {
      await changeByokPlan(actor, (from) => renewedPlan(from, tier, interval), {
        resume: true,
        quote,
      });
    },

    // Each billing event fixes missed seat counts; a failed update fails it, so it is redelivered.
    async sync(customerId) {
      await pull(customerId);
      await reconcileSeats({ customerId });
    },
    async reportPartnerSales(customerId) {
      const account = await prisma.billingAccount.findUnique({
        where: { customerId },
        select: { organizationId: true },
      });
      await partnerSales.report(customerId, account?.organizationId ?? null);
    },

    async syncForActor(actor) {
      const { organizationId } = await organization(actor);
      const account = await billingAccountForOrganization(prisma, organizationId);
      const token = account?.storePurchaseToken;
      if (token) await asSystemClient(() => storeBilling.syncStorePurchase(token));
      else if (account) await sync(account.customerId);
    },

    syncSeats: (organizationId) => reconcileSeats({ organizationId }),
    drainSeatUpdates,

    async claimReferral(actor, code) {
      const { organizationId, isOwner } = await organization(actor);
      if (isOwner) await referrals.claim(organizationId, code, actor.userId);
    },

    async redeemCreditCode(actor, code) {
      const { organizationId } = await managedOrganization(actor);
      const credited = await grantCreditCode(prisma, {
        userId: actor.userId,
        organizationId,
        code,
      });
      await publishOrganizationChange(prisma, deps.realtime, credited);
    },

    async cancelForDeletedUser(userId) {
      for (const account of await departingAccounts(prisma, userId))
        await cancel(account.organizationId);
    },

    async cancelOrganizationSubscriptions(organizationId, expectedCustomerId) {
      if (expectedCustomerId || (await billingAccountForOrganization(prisma, organizationId)))
        await cancel(organizationId, expectedCustomerId);
    },
  };
}
