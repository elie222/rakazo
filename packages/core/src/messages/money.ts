import type { MoneyCategoryIcon, MoneySpending, MoneyTransaction } from "@rakazo/contracts";
import { MoneyBlock } from "@rakazo/contracts";
import { formatMinorAmount } from "../billing/spending.js";
import { flatProductText } from "./product-text.js";

const TOP_CATEGORIES = 4;

type Dates = { from: string; to: string };

/** One line of a list on a money card. */
export type MoneyRow = { name: string; detail: string; amount: string };

export type MoneyCategoryRow = {
  /** Absent for the row that gathers the smaller categories. */
  name?: string;
  icon: MoneyCategoryIcon;
  amount: string;
  /** Absent when refunds leave nothing spent. */
  percent?: string;
  /** The ring part it belongs to: 0 to 3 for the largest categories, 4 for all the others. */
  part: number;
};

/** Whole minor units, so sums of amounts such as 0.1 and 0.2 stay exact. */
function minorUnits(amount: number, currency: string): number {
  const { maximumFractionDigits = 2 } = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
  }).resolvedOptions();
  return Math.round(amount * 10 ** maximumFractionDigits) || 0;
}

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

const utcDay = (date: string) => new Date(`${date}T00:00:00Z`);

const nextDay = (date: string) =>
  new Date(utcDay(date).getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

/** A calendar date as written, naming the year only when it is not this one. */
function dateText(date: string, locale: string, options: Intl.DateTimeFormatOptions): string {
  const day = utcDay(date);
  const year = day.getUTCFullYear() === new Date().getFullYear() ? undefined : "numeric";
  return new Intl.DateTimeFormat(locale, { ...options, year, timeZone: "UTC" }).format(day);
}

const shortDate = (date: string, locale: string) =>
  dateText(date, locale, { month: "short", day: "numeric" });

const rangeText = ({ from, to }: Dates, locale: string) =>
  from === to ? shortDate(from, locale) : `${shortDate(from, locale)} – ${shortDate(to, locale)}`;

const startsMonth = ({ from, to }: Dates) =>
  from.endsWith("-01") && from.slice(0, 7) === to.slice(0, 7);

const isFullMonth = (dates: Dates) => startsMonth(dates) && nextDay(dates.to).endsWith("-01");

function accountText({ account, ending }: { account?: string; ending?: string }): string {
  return [account, ending && `··${ending}`].filter(Boolean).join(" ");
}

export function moneyTransactionRows(
  transactions: readonly MoneyTransaction[],
  currency: string,
  locale: string,
): MoneyRow[] {
  return transactions.map(({ name, amount, date, ...account }) => {
    const minor = minorUnits(amount, currency);
    const shown = formatMinorAmount(Math.abs(minor), currency, locale);
    return {
      name,
      detail: [accountText(account), shortDate(date, locale)].filter(Boolean).join(" · "),
      amount: minor < 0 ? `+${shown}` : shown,
    };
  });
}

export function moneyBalances(
  accounts: Extract<MoneyBlock["card"], { type: "balances" }>["accounts"],
  currency: string,
  locale: string,
): { total: string; rows: MoneyRow[] } {
  const money = (minor: number) => formatMinorAmount(minor, currency, locale);
  const amounts = accounts.map(({ amount }) => minorUnits(amount, currency));
  return {
    total: money(sum(amounts)),
    rows: accounts.map(({ name, ending, type }, index) => ({
      name,
      detail: [type, ending && `··${ending}`].filter(Boolean).join(" · "),
      amount: money(amounts[index]!),
    })),
  };
}

/** Everything a spending card shows for one period; `back` counts periods before the newest. */
export function moneySpending(
  { periods }: Pick<MoneySpending, "periods">,
  currency: string,
  locale: string,
  back = 0,
) {
  const money = (minor: number) => formatMinorAmount(minor, currency, locale);
  const newestFirst = [...periods].sort((a, b) => b.from.localeCompare(a.from));
  const period = newestFirst[back]!;
  const earlier = newestFirst[back + 1];
  const categories = period.categories
    .map((category) => ({ ...category, minor: minorUnits(category.amount, currency) }))
    .sort((a, b) => Number(a.icon === "other") - Number(b.icon === "other") || b.minor - a.minor);
  const total = sum(categories.map(({ minor }) => minor));
  const named = categories.filter(({ icon }) => icon !== "other").length;
  const topCount = Math.min(TOP_CATEGORIES, named);
  const rest = categories.slice(topCount);
  const cardCategories: Array<{ name?: string; icon: MoneyCategoryIcon; minor: number }> = [
    ...categories.slice(0, topCount),
    ...(rest.length ? [{ icon: "other" as const, minor: sum(rest.map((row) => row.minor)) }] : []),
  ];
  const percent = new Intl.NumberFormat(locale, { style: "percent" });
  const toRows = (rows: typeof cardCategories): MoneyCategoryRow[] => {
    const spent = sum(rows.map(({ minor }) => Math.max(0, minor)));
    return rows.map(({ name, icon, minor }, index) => ({
      name,
      icon,
      amount: money(minor),
      percent: minor > 0 ? percent.format(minor / spent) : undefined,
      part: index < topCount ? index : TOP_CATEGORIES,
    }));
  };
  const spent = sum(cardCategories.map(({ minor }) => Math.max(0, minor)));
  let start = 0;
  // Parts of a ring 100 units around.
  const ring = cardCategories.flatMap(({ minor }, index) => {
    if (minor <= 0) return [];
    const length = (minor / spent) * 100;
    const part = { part: index < topCount ? index : TOP_CATEGORIES, start, length };
    start += length;
    return [part];
  });
  const earlierTotal = earlier
    ? sum(earlier.categories.map(({ amount }) => minorUnits(amount, currency)))
    : 0;
  const comparable =
    earlier &&
    earlierTotal > 0 &&
    isFullMonth(period) &&
    isFullMonth(earlier) &&
    nextDay(earlier.to) === period.from;
  return {
    label: startsMonth(period)
      ? dateText(period.from, locale, { month: "long" })
      : rangeText(period, locale),
    range: rangeText(period, locale),
    total: money(total),
    change: comparable
      ? {
          percent: new Intl.NumberFormat(locale, {
            style: "percent",
            maximumFractionDigits: 1,
            signDisplay: "exceptZero",
          }).format((total - earlierTotal) / earlierTotal),
          from: dateText(earlier.from, locale, { month: "short" }),
        }
      : undefined,
    cardRows: toRows(cardCategories),
    rows: toRows(categories),
    ring,
    pending: period.pending ? money(minorUnits(period.pending, currency)) : undefined,
    largest: moneyTransactionRows(period.largest ?? [], currency, locale),
    hasEarlier: Boolean(earlier),
    hasLater: back > 0,
  };
}

/** A money card as plain lines, for the bot's own history, reply previews and linked chats. */
export function moneyTextLines(block: unknown): string[] {
  const parsed = MoneyBlock.safeParse(block);
  if (!parsed.success) return [];
  const { card, currency } = parsed.data;
  return cardLines(card, currency, "en-US").flatMap((line) => flatProductText(line) ?? []);
}

function cardLines(card: MoneyBlock["card"], currency: string, locale: string): string[] {
  const rowLine = ({ name, detail, amount }: MoneyRow) =>
    `${name}${detail ? ` (${detail})` : ""}: ${amount}`;
  if (card.type === "balances") {
    const { total, rows } = moneyBalances(card.accounts, currency, locale);
    return [`Balances: ${total}`, ...rows.map(rowLine)];
  }
  if (card.type === "transactions")
    return [
      `Transactions: ${card.subtitle}`,
      ...moneyTransactionRows(card.transactions, currency, locale).map(rowLine),
    ];
  return card.periods.flatMap((_, back) => {
    const spending = moneySpending(card, currency, locale, back);
    return [
      `Spending, ${spending.range}: ${spending.total}`,
      ...spending.rows.map(({ name, amount }) => `${name}: ${amount}`),
      ...(spending.pending ? [`Pending, not in the total: ${spending.pending}`] : []),
      ...(spending.largest.length ? ["Largest transactions:"] : []),
      ...spending.largest.map(rowLine),
    ];
  });
}
