import type { BillingStatus } from "@rakazo/contracts";
import { MODEL_CREDIT_AMOUNTS, ModelCreditAmountSchema } from "@rakazo/contracts/billing";
import {
  billingDate,
  ownKeySubscriptionCents,
  subscribedTier,
  subscriptionLive,
} from "@rakazo/core/subscription";
import type { Result, Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rpc } from "../api/client.ts";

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

function currency(amount: number, code = "USD"): string {
  return new Intl.NumberFormat("en-US", { currency: code, style: "currency" }).format(amount);
}

function formatSummary(spaceId: string, status: BillingStatus): Result<"billingOverview"> {
  const date = billingDate(status);
  const ownKeyCents = ownKeySubscriptionCents(status);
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
      status.computerHoursLeft == null ? "" : hoursFormat.format(status.computerHoursLeft),
    media: status.media
      ? `${currency(status.media.leftCents / 100)} of ${currency(status.media.limitCents / 100)} left`
      : "",
    canManage: status.canManage && status.hasCustomer,
    canCheckout: status.canManage && !status.access && !subscriptionLive(status.state),
    canBuyCredits: status.canManage && status.creditPurchasesEnabled === true,
    canSelectCredits:
      status.canManage && (status.creditPurchasesEnabled === true || (status.balanceUsd ?? 0) > 0),
    canStartMonthlyCredits: !subscriptionLive(status.state) || ownKeyCents !== null,
    creditAmounts: MODEL_CREDIT_AMOUNTS.map((cents) => ({
      key: String(cents),
      label: currency(cents / 100),
    })),
  };
}

export const billingSources: Pick<
  Sources,
  "billingOverview" | "startBillingBrowser" | "refreshBilling"
> = {
  billingOverview: async ([spaceId], store) =>
    formatSummary(spaceId, await rpc(store, "billing/status", undefined, { space: spaceId })),
  refreshBilling: async ([spaceId], store) => {
    const result = await reply(async () => {
      await rpc(store, "billing/refresh", undefined, { space: spaceId });
    });
    return { ...result, spaceId };
  },
  startBillingBrowser: async ([spaceId, action, amount, returnToApp], store) => {
    let url = "";
    const { error } = await reply(async () => {
      if (!["manage", "subscribe", "once", "monthly"].includes(action))
        throw new Refusal("Could not open billing.");
      const options = { space: spaceId };
      const result =
        action === "manage"
          ? await rpc(store, "billing/portal", {}, options)
          : action === "subscribe"
            ? await rpc(store, "billing/checkout", {}, options)
            : await rpc(
                store,
                "billing/purchaseCredits",
                {
                  amountCents: ModelCreditAmountSchema.parse(Number(amount)),
                  monthly: action === "monthly",
                  client: returnToApp && exactHost() === "native" ? "exact" : undefined,
                },
                options,
              );
      if (!/^https?:\/\//.test(result.url)) throw new Refusal("Could not open billing.");
      url = result.url;
    });
    return { error, url, spaceId };
  },
};
