import { i18n } from "@lingui/core";
import { msg, ph, plural, t } from "@lingui/core/macro";
import type {
  BillingKind,
  BillingStatus,
  SpendingLimit,
  SpendingPeriod,
  UsageBillingSource,
  UsageBreakdown,
} from "@rakazo/contracts";
import { planUsageMultiple, usdToCredits } from "@rakazo/contracts";
import { billingDate, formatMinorAmount, futureTimeUntilParts, transcriptTime } from "@rakazo/core";
import { usageModelKey } from "@rakazo/core/usage-model-labels";

/**
 * Prices and billing dates both apps show, kept here so they read the same on each. Static
 * descriptors keep the copy in Lingui extraction, under the macro-generated catalog IDs so the
 * existing translations still apply.
 */

export function customUsageNote(
  models: UsageBreakdown["modelOptions"],
  names: ReadonlyMap<string, string>,
) {
  return models.some((row) => (names.get(usageModelKey(row)) ?? row.model) !== row.model)
    ? i18n._(msg`Custom models use current names. Usage is grouped by model ID across servers.`)
    : undefined;
}

type Price = NonNullable<BillingStatus["price"]>;

/** "$12" from an amount in minor units, without cents when it is whole. */
export function formatBillingAmount(minorUnits: number, currency: string, locale: string): string {
  return formatMinorAmount(minorUnits, currency, locale, { wholeWithoutCents: true });
}

/** "$12 / month" from a provider price in minor units. */
export function formatBillingPrice(price: Price, locale: string): string {
  const amount = formatBillingAmount(price.amount, price.currency, locale);
  const period = billingPeriod(price.interval, price.intervalCount);
  return i18n._({
    id: "0EBqaS",
    message: "{amount} / {period}",
    values: { amount, period },
  });
}

/** "$12 / month" from a monthly plan price in US cents. */
export function formatMonthlyPrice(cents: number, locale: string): string {
  return formatBillingPrice(
    { amount: cents, currency: "usd", interval: "month", intervalCount: 1 },
    locale,
  );
}

/** "2.5× usage" beside a monthly plan, against the smallest one; none for the smallest. */
export function planUsageLabel(cents: number, locale: string): string | null {
  const multiple = planUsageMultiple(cents);
  if (multiple <= 1) return null;
  return i18n._({
    id: "B9XMpo",
    message: "{multiple}× usage",
    values: { multiple: new Intl.NumberFormat(locale).format(multiple) },
  });
}

/** "3× AI usage" for a tier multiple > 1; null for 1×. */
export function tierAiUsageLabel(multiple: number | undefined, locale: string): string | null {
  if (!multiple || multiple <= 1) return null;
  return t`${ph({ multiple: new Intl.NumberFormat(locale).format(multiple) })}× AI usage`;
}

/** "2,000 credits" formatted with the locale's grouping separator. */
export function formatCredits(credits: number, locale: string): string {
  return plural(Math.round(credits), {
    one: `${new Intl.NumberFormat(locale).format(Math.round(credits))} credit`,
    other: `${new Intl.NumberFormat(locale).format(Math.round(credits))} credits`,
  });
}

function billingPeriod(interval: Price["interval"], count: number): string {
  if (count === 1) {
    if (interval === "day") return i18n._({ id: "/ITcnz", message: "day" });
    if (interval === "week") return i18n._({ id: "64X6l4", message: "week" });
    if (interval === "month") return i18n._({ id: "kY2ll9", message: "month" });
    return i18n._({ id: "7qI8sJ", message: "year" });
  }
  if (interval === "day")
    return i18n._({ id: "6UxNGy", message: "{count} days", values: { count } });
  if (interval === "week")
    return i18n._({ id: "YuGiH0", message: "{count} weeks", values: { count } });
  if (interval === "month")
    return i18n._({ id: "/RQB8K", message: "{count} months", values: { count } });
  return i18n._({ id: "lmeS7J", message: "{count} years", values: { count } });
}

/** "Dec 2, 2026" from an ISO date. */
export function formatBillingDate(iso: string, locale: string): string {
  return new Date(iso).toLocaleDateString(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/** "Renews Dec 2, 2026", or when the trial or subscription ends. */
export function billingDateLabel(status: BillingStatus, locale: string): string | null {
  const date = billingDate(status);
  if (!date) return null;
  const day = formatBillingDate(date.at, locale);
  if (date.kind === "trial")
    return i18n._({ id: "Nlt+k3", message: "Trial ends {day}", values: { day } });
  return date.kind === "ends"
    ? i18n._({ id: "NHSZCc", message: "Ends {day}", values: { day } })
    : i18n._({ id: "0oKxPe", message: "Renews {day}", values: { day } });
}

/** A single-unit wait until a future reset ("6 days", "12 hours", "50 minutes"); empty once past. */
export function formatResetWait(iso: string | null, now = Date.now()): string {
  const wait = futureTimeUntilParts(iso, now);
  if (!wait) return "";
  switch (wait.unit) {
    case "day":
      return plural(wait.value, { one: "# day", other: "# days" });
    case "hour":
      return plural(wait.value, { one: "# hour", other: "# hours" });
    case "minute":
      return plural(wait.value, { one: "# minute", other: "# minutes" });
  }
}

export function spendingPeriods(): Array<{ value: SpendingPeriod; label: string }> {
  return [
    { value: "day", label: t`Daily` },
    { value: "week", label: t`Weekly` },
    { value: "month", label: t`Monthly` },
    { value: "none", label: t`No reset` },
  ];
}

/** The limit as one line, such as "$200.00 a month". */
export function spendingLimitSummary(
  locale: string,
  { amount, currency, period }: SpendingLimit,
): string {
  const shown = formatMinorAmount(amount, currency, locale);
  if (period === "day") return t`${ph({ amount: shown })} a day`;
  if (period === "week") return t`${ph({ amount: shown })} a week`;
  if (period === "month") return t`${ph({ amount: shown })} a month`;
  return t`${ph({ amount: shown })} in total`;
}

/** What counts against the limit now, such as "$23.40 spent this month". */
export function spendingSpentSummary(
  locale: string,
  spent: number,
  { currency, period }: SpendingLimit,
): string {
  const shown = formatMinorAmount(spent, currency, locale);
  if (period === "day") return t`${ph({ amount: shown })} spent today`;
  if (period === "week") return t`${ph({ amount: shown })} spent this week`;
  if (period === "month") return t`${ph({ amount: shown })} spent this month`;
  return t`${ph({ amount: shown })} spent`;
}

/** Short label for who paid for a usage row, or null when unrecorded. */
export function usageBillingLabel(billing: UsageBillingSource | null | undefined): string | null {
  switch (billing) {
    case "subscription":
      return t`Subscription`;
    case "credits":
      return t`Credits`;
    case "organization":
      return t`Organization`;
    case "api_key":
      return t`API key`;
    case "custom_endpoint":
      return t`Custom endpoint`;
    case "deployment":
      return t`Included`;
    default:
      return null;
  }
}

/** What a kind of spend is called on screen. */
function billingKindLabel(kind: BillingKind): string {
  switch (kind) {
    case "model":
      return t`Chat`;
    case "paid_service":
      return t`Paid services`;
    case "speech":
      return t`Voice`;
    case "image":
      return t`Images`;
    case "video":
      return t`Video`;
    case "computer":
      return t`Computers`;
    case "meeting":
      return t`Meeting bots`;
    case "telephony":
      return t`Phone calls`;
    case "web_search":
      return t`Web search`;
  }
}

/** Each kind's spend this period and, where the plan limits it, what is left of that limit. */
export function kindUsageRows(usage: NonNullable<BillingStatus["kindUsage"]>, locale: string) {
  const number = new Intl.NumberFormat(locale);
  return usage.map(({ kind, usedUsd, limit }) => ({
    kind,
    label: billingKindLabel(kind),
    used: t`${ph({ credits: formatCredits(usdToCredits(usedUsd), locale) })} used`,
    limit: limit && {
      leftPercent:
        limit.limitUsd > 0
          ? Math.max(0, Math.min(100, Math.round((limit.leftUsd / limit.limitUsd) * 100)))
          : 0,
      text: t`${ph({ left: number.format(usdToCredits(limit.leftUsd)) })} of ${ph({ limit: formatCredits(usdToCredits(limit.limitUsd), locale) })} left`,
    },
  }));
}

/** Shown before an action of unknown length starts, such as "About 12 minutes available". */
export function timeAvailableLabel(seconds: number): string {
  const minutes = Math.max(1, Math.floor(seconds / 60));
  return plural(minutes, { one: "About # minute available", other: "About # minutes available" });
}

/** The countdown near an action's time limit, such as "0:42 left". */
export function countdownLabel(seconds: number): string {
  return t`${ph({ clock: transcriptTime(seconds * 1000) })} left`;
}

/** The countdown once it runs, else the time available before the action starts, else null. */
export function timeLimitLine(countdown: number | null, availableSeconds?: number): string | null {
  if (countdown !== null) return countdownLabel(countdown);
  return availableSeconds === undefined ? null : timeAvailableLabel(availableSeconds);
}
