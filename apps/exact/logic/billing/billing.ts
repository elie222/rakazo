import type { BillingStatus } from "@rakazo/contracts";
import {
  ByokIntervalSchema,
  ByokPlanQuoteSchema,
  ByokTierSchema,
  byokTierChangeOffered,
  byokTrialRenewalOffered,
  byokYearlySwitchSavings,
  HeldCreditAmountSchema,
  isCancelledTrial,
  MODEL_CREDIT_AMOUNTS,
  ModelCreditAmountSchema,
  paymentOverdue,
} from "@rakazo/contracts/billing";
import {
  billingDate,
  formatComputerHoursLeft,
  ownKeySubscriptionCents,
  subscribedTier,
  subscriptionLive,
  tierPriceCents,
} from "@rakazo/core/subscription";
import type { Result, Sources } from "../../app.contract.d.ts";
import { KEPT, Refusal, reply, rpc, serverBase } from "../api/client.ts";
import { referralRewardLabel } from "./referral.ts";

const STATE: Record<BillingStatus["state"], string> = {
  none: "Inactive",
  trialing: "Trial",
  active: "Active",
  past_due: "Past due",
  incomplete: "Incomplete",
  unpaid: "Unpaid",
  paused: "Paused",
  canceled: "Canceled",
};

const DATE_LABEL = { trial: "Trial ends", ends: "Ends", renews: "Renews" };
const dateFormat = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });
const hoursFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const computerHoursFormat = new Intl.NumberFormat("en-US", {
  style: "unit",
  unit: "hour",
  maximumFractionDigits: 1,
});

function currency(amount: number, code = "USD"): string {
  return new Intl.NumberFormat("en-US", { currency: code, style: "currency" }).format(amount);
}

function ownKeyOffers(status: BillingStatus) {
  if (status.creditPurchasesEnabled === undefined || paymentOverdue(status)) return [];
  if (status.byokTiers?.length) {
    return status.byokTiers.map((tier) => ({
      key: tier.tier,
      name: tier.name,
      monthly: currency(tier.monthlyPriceCents / 100),
      yearly: tier.annualPriceCents ? currency(tier.annualPriceCents / 100) : "",
      computerHours: hoursFormat.format(tier.computerHours),
    }));
  }
  if (status.byokPriceCents === undefined) return [];
  return [
    {
      key: "standard",
      name: "Own API key",
      monthly: status.byokPriceCents == null ? "" : currency(status.byokPriceCents / 100),
      yearly: status.byokAnnualPriceCents ? currency(status.byokAnnualPriceCents / 100) : "",
      computerHours: "",
    },
  ];
}

function ownKeyChanges(status: BillingStatus): Result<"billingOverview">["ownKeyChanges"] {
  const current = status.byokPriceCents;
  if (!status.canChangeByokPlan || !current) return [];
  const interval = status.byokInterval ?? "month";
  const quote = {
    tier: status.byokTier ?? "standard",
    interval,
    state: status.state,
    amountCents: current,
  };
  const trial = status.state === "trialing";
  const changes: Result<"billingOverview">["ownKeyChanges"] = [];
  if (byokTierChangeOffered(status)) {
    for (const tier of status.byokTiers ?? []) {
      const amount = tierPriceCents(tier, interval);
      if (tier.tier === quote.tier || !amount) continue;
      const price = `${currency(amount / 100)} / ${interval}`;
      const plan = `Your plan becomes ${price}.`;
      let terms = plan;
      if (trial) terms = `Your plan becomes ${price} when your trial ends.`;
      else if (amount > current)
        terms = `${plan} Your card is charged the prorated difference today.`;
      else if (amount < current)
        terms = `${plan} The unused difference is credited to your next invoice.`;
      changes.push({
        key: tier.tier,
        label: `${tier.name} · ${price}`,
        callout: `Switch to ${tier.name}?`,
        terms,
        quote: { ...quote, nextAmountCents: amount },
      });
    }
  }
  const yearly = status.byokAnnualPriceCents;
  if (yearly && byokYearlySwitchSavings(status) !== null) {
    const price = currency(yearly / 100);
    changes.push({
      key: "yearly",
      label: `Yearly · ${price} / year`,
      callout: "Switch to yearly?",
      terms: trial
        ? `Your plan becomes ${price} / year when your trial ends.`
        : `Your card is charged ${price} today, less the unused part of this month.`,
      quote: { ...quote, nextAmountCents: yearly },
    });
  }
  return changes;
}

function trialRenewals(status: BillingStatus): Result<"billingOverview">["trialRenewals"] {
  const current = ownKeySubscriptionCents(status);
  if (!status.canRenewByokTrial || !current || !byokTrialRenewalOffered(status)) return [];
  const from = {
    tier: status.byokTier ?? "standard",
    interval: status.byokInterval ?? "month",
    state: "trialing",
    amountCents: current,
  };
  const options: Result<"billingOverview">["trialRenewals"] = [];
  for (const offer of status.byokTiers ?? []) {
    for (const interval of ["month", "year"] as const) {
      const amount =
        offer.tier === from.tier && interval === from.interval
          ? current
          : tierPriceCents(offer, interval);
      if (!amount) continue;
      const price = `${currency(amount / 100)} / ${interval}`;
      options.push({
        tier: offer.tier,
        interval,
        label: `${offer.name} · ${price}`,
        terms: `Your plan will continue for ${price} when your trial ends.`,
        quote: { ...from, nextAmountCents: amount },
      });
    }
  }
  return options;
}

function editableMonthlyCredits(status: BillingStatus): number {
  return status.canChangeMonthlyCredits &&
    status.creditPurchasesEnabled &&
    subscriptionLive(status.state)
    ? (status.monthlyAmountCents ?? 0)
    : 0;
}

function formatSummary(spaceId: string, status: BillingStatus): Result<"billingOverview"> {
  const date = billingDate(status);
  const ownKeyCents = ownKeySubscriptionCents(status);
  const monthlyCredits = editableMonthlyCredits(status);
  const renewals = trialRenewals(status);
  const price =
    ownKeyCents === null
      ? status.price
      : {
          amount: ownKeyCents,
          currency: "USD",
          interval: status.byokInterval ?? "month",
          intervalCount: 1,
        };
  const billPeriod =
    price?.intervalCount === 1
      ? price.interval
      : price
        ? `${price.intervalCount} ${price.interval}s`
        : "";
  return {
    loaded: true,
    spaceId,
    state: STATE[status.state],
    plan:
      status.funding === "credits"
        ? "Rakazo credits"
        : status.funding === "byok"
          ? (subscribedTier(status)?.name ?? "Own API key")
          : "",
    price: price ? `${currency(price.amount / 100, price.currency)} / ${billPeriod}` : "",
    dateLabel: date ? DATE_LABEL[date.kind] : "",
    date: date ? dateFormat.format(new Date(date.at)) : "",
    balance: status.balanceUsd == null ? "" : currency(status.balanceUsd),
    computerHours:
      status.computerHoursLeft == null
        ? ""
        : formatComputerHoursLeft(status.computerHoursLeft, "en-US"),
    computerResetDate: status.computerHoursResetAt
      ? dateFormat.format(new Date(status.computerHoursResetAt))
      : "",
    canSeeComputerUsage: status.canManage && status.computerHoursLeft != null,
    standardComputerHours: status.standardComputerHours === true,
    media: status.media
      ? `${currency(status.media.leftCents / 100)} of ${currency(status.media.limitCents / 100)} left`
      : "",
    hasReferral: Boolean(status.referral),
    referralEarned: referralRewardLabel(status.referral?.rewards ?? 0),
    canManage: status.canManage && status.hasCustomer,
    canCheckout: status.canManage && !status.access && !subscriptionLive(status.state),
    canBuyCredits: status.canManage && status.creditPurchasesEnabled === true,
    canSelectCredits:
      status.canManage && (status.creditPurchasesEnabled === true || (status.balanceUsd ?? 0) > 0),
    canStartMonthlyCredits: !subscriptionLive(status.state) || ownKeyCents !== null,
    requiresPlan: status.access === false,
    canChoosePlan: status.canManage,
    planAction: paymentOverdue(status) ? "manage" : "subscribe",
    ownKeyOffers: ownKeyOffers(status),
    ownKeyChanges: ownKeyChanges(status),
    canStartPlanNow:
      status.canEndTrial === true &&
      status.canManage &&
      status.hasCustomer &&
      status.state === "trialing" &&
      !status.cancelAtPeriodEnd,
    canRenewTrialInPortal:
      status.canManage &&
      status.hasCustomer &&
      isCancelledTrial(status) === true &&
      renewals.length === 0,
    trialRenewals: renewals,
    monthlyCredits,
    monthlyCreditLabel: monthlyCredits > 0 ? currency(monthlyCredits / 100) : "",
    creditAmounts: MODEL_CREDIT_AMOUNTS.map((cents) => ({
      key: String(cents),
      label: currency(cents / 100),
    })),
  };
}

const emptyBilling = {
  ...formatSummary("", {
    state: "none",
    access: true,
    canManage: false,
    trialAvailable: false,
    trialDays: 0,
    price: null,
    seats: 0,
    trialEndsAt: null,
    currentPeriodEndsAt: null,
    cancelAtPeriodEnd: false,
    hasCustomer: false,
  }),
  loaded: false,
};

export const billingSources: Pick<
  Sources,
  | "billingOverview"
  | "billingComputerUsage"
  | "startBillingBrowser"
  | "startOwnKeyPlan"
  | "refreshBilling"
  | "changeMonthlyCredits"
  | "changeOwnKeyPlan"
  | "endBillingTrial"
  | "renewBillingTrial"
> = {
  billingOverview: async ([spaceId], store) =>
    spaceId
      ? formatSummary(spaceId, await rpc(store, "billing/status", undefined, { space: spaceId }))
      : emptyBilling,
  billingComputerUsage: async ([spaceId], store) => {
    const { computers, otherHours } = await rpc(store, "billing/computerUsage", undefined, {
      space: spaceId,
    });
    return {
      rows: computers.map((computer) => ({
        key: computer.id,
        name:
          computer.scope === "team" ? "Team Computer" : (computer.botName ?? "Private Computer"),
        hours: computerHoursFormat.format(computer.hours),
      })),
      other: otherHours > 0 ? computerHoursFormat.format(otherHours) : "",
    };
  },
  startOwnKeyPlan: async ([spaceId, key, period], store) => {
    let url = "";
    const { error } = await reply(async () => {
      const options = { space: spaceId, base: serverBase(store), token: store.get(KEPT.token) };
      const sameSession = () =>
        options.base === serverBase(store) && options.token === store.get(KEPT.token);
      const status = await rpc(store, "billing/status", undefined, options);
      const tier = ByokTierSchema.parse(key);
      const interval = ByokIntervalSchema.parse(period);
      const offer = ownKeyOffers(status).find((offer) => offer.key === tier);
      if (!status.canManage || !offer || (interval === "year" && !offer.yearly))
        throw new Refusal("That plan is no longer available.");
      if (!sameSession()) throw new Refusal("Your sign-in changed. Try again.");
      if (status.access === true) return;
      const client = exactHost() === "native" ? "exact" : undefined;
      const result = await rpc(
        store,
        "billing/selectFunding",
        { funding: "byok", client, tier, interval },
        options,
      );
      if (!sameSession()) throw new Refusal("Your sign-in changed. Try again.");
      if (result.url && !/^https?:\/\//.test(result.url))
        throw new Refusal("Could not open billing.");
      url = result.url ?? "";
    });
    return { error, url, spaceId };
  },
  changeMonthlyCredits: async ([spaceId, shownAmount, nextAmount], store) => {
    const result = await reply(async () => {
      await rpc(
        store,
        "billing/setMonthlyCredits",
        {
          amountCents: ModelCreditAmountSchema.parse(nextAmount),
          expectedAmountCents: HeldCreditAmountSchema.parse(shownAmount),
        },
        { space: spaceId },
      );
    });
    return { ...result, spaceId };
  },
  changeOwnKeyPlan: async ([spaceId, key, shownQuote], store) => {
    const result = await reply(async () => {
      const quote = ByokPlanQuoteSchema.parse(shownQuote);
      const options = { space: spaceId };
      if (key === "yearly") await rpc(store, "billing/switchToYearly", { quote }, options);
      else
        await rpc(store, "billing/changeTier", { tier: ByokTierSchema.parse(key), quote }, options);
    });
    return { ...result, spaceId };
  },
  endBillingTrial: async ([spaceId], store) => {
    const result = await reply(async () => {
      await rpc(store, "billing/endTrial", undefined, { space: spaceId });
    });
    return { ...result, spaceId };
  },
  renewBillingTrial: async ([spaceId, renewal], store) => {
    const result = await reply(async () => {
      await rpc(
        store,
        "billing/renewTrial",
        {
          tier: ByokTierSchema.parse(renewal.tier),
          interval: ByokIntervalSchema.parse(renewal.interval),
          quote: ByokPlanQuoteSchema.parse(renewal.quote),
        },
        { space: spaceId },
      );
    });
    return { ...result, spaceId };
  },
  refreshBilling: async ([spaceId], store) => {
    let requiresPlan = false;
    const result = await reply(async () => {
      const status = await rpc(store, "billing/refresh", undefined, { space: spaceId });
      requiresPlan = status.access === false;
    });
    return { ...result, spaceId, requiresPlan };
  },
  startBillingBrowser: async ([spaceId, action, amount, returnToApp], store) => {
    let url = "";
    const { error } = await reply(async () => {
      if (!["manage", "subscribe", "once", "monthly"].includes(action))
        throw new Refusal("Could not open billing.");
      const options = { space: spaceId };
      const client = returnToApp && exactHost() === "native" ? "exact" : undefined;
      const result =
        action === "manage"
          ? await rpc(store, "billing/portal", { client }, options)
          : action === "subscribe"
            ? await rpc(store, "billing/checkout", { client }, options)
            : await rpc(
                store,
                "billing/purchaseCredits",
                {
                  amountCents: ModelCreditAmountSchema.parse(Number(amount)),
                  monthly: action === "monthly",
                  client,
                },
                options,
              );
      if (!/^https?:\/\//.test(result.url)) throw new Refusal("Could not open billing.");
      url = result.url;
    });
    return { error, url, spaceId };
  },
};
