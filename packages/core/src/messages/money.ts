import type {
  MessageBlock,
  MoneyCategoryIcon,
  MoneySpending,
  MoneyTransaction,
} from "@rakazo/contracts";
import { MoneyBlock } from "@rakazo/contracts";
import { formatMinorAmount } from "../billing/minor-amount.js";
import { flatProductText } from "./product-text.js";

const TOP_CATEGORIES = 4;

type Dates = { from: string; to: string };

/** One line of a list on a money card. */
export type MoneyRow = { name: string; detail: string; amount: string };

export type MoneyCategoryRow = {
  /** Absent for the row "Other": what the service leaves unnamed and, on the card, the smaller ones. */
  name?: string;
  icon: MoneyCategoryIcon;
  amount: string;
  /** Absent when refunds leave nothing spent. */
  percent?: string;
  /** Where its ring part starts and how long it is, in hundredths of the ring; 0 long for no part. */
  start: number;
  length: number;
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

const thisYear = () => new Date().getFullYear();

/** A calendar date as written, naming its year unless that is the `known` one. */
function dateText(
  date: string,
  locale: string,
  known: number | null,
  options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" },
): string {
  const day = utcDay(date);
  const year = day.getUTCFullYear() === known ? undefined : "numeric";
  return new Intl.DateTimeFormat(locale, { ...options, year, timeZone: "UTC" }).format(day);
}

const rangeText = ({ from, to }: Dates, locale: string, known: number | null) =>
  [...new Set([from, to])].map((date) => dateText(date, locale, known)).join(" – ");

/** Keeps a date or an amount whole and in its own order inside text that runs the other way. */
const isolated = (text: string) => `\u2068${text.replace(/\s/g, "\u00A0")}\u2069`;

const isFullMonth = ({ from, to }: Dates) =>
  from.endsWith("-01") && from.slice(0, 7) === to.slice(0, 7) && nextDay(to).endsWith("-01");

function transactionRows(
  transactions: readonly MoneyTransaction[],
  currency: string,
  locale: string,
  known: number | null,
): MoneyRow[] {
  return transactions.map(({ name, amount, date, account }) => {
    const minor = minorUnits(amount, currency);
    const shown = formatMinorAmount(Math.abs(minor), currency, locale);
    const day = isolated(dateText(date, locale, known));
    return {
      name,
      detail: account ? `${account} · ${day}` : day,
      amount: minor < 0 ? `+${shown}` : shown,
    };
  });
}

/** The rows of a balances or transactions card, and what its balances add up to. */
export function moneyList(
  card: Exclude<MoneyBlock["card"], { type: "spending" }>,
  currency: string,
  locale: string,
  known: number | null = thisYear(),
): { total?: string; rows: MoneyRow[] } {
  if (card.type === "transactions")
    return { rows: transactionRows(card.transactions, currency, locale, known) };
  const money = (minor: number) => formatMinorAmount(minor, currency, locale);
  const amounts = card.accounts.map(({ amount }) => minorUnits(amount, currency));
  return {
    total: money(sum(amounts)),
    rows: card.accounts.map(({ name, type = "" }, index) => ({
      name,
      detail: type,
      amount: money(amounts[index]!),
    })),
  };
}

/** Everything a spending card shows for one period; `back` counts periods before the newest. */
export function moneySpending(
  { periods, subtitle }: Pick<MoneySpending, "periods" | "subtitle">,
  currency: string,
  locale: string,
  back = 0,
  known: number | null = thisYear(),
) {
  const money = (minor: number) => formatMinorAmount(minor, currency, locale);
  const newestFirst = [...periods].sort((a, b) => b.from.localeCompare(a.from));
  const period = newestFirst[back]!;
  const earlier = newestFirst[back + 1];
  const categories = period.categories
    .map(({ name, icon, amount }) => {
      const minor = minorUnits(amount, currency);
      return { name, icon, minor, spent: Math.max(0, minor) };
    })
    .sort((a, b) => b.minor - a.minor);
  const add = (rows: typeof categories, key: "minor" | "spent") => sum(rows.map((row) => row[key]));
  const total = add(categories, "minor");
  const allSpent = add(categories, "spent");
  const named = categories.filter(({ name }) => name);
  const unnamed = categories.filter(({ name }) => !name);
  const other = (rows: typeof categories) =>
    rows.length
      ? [{ icon: "other" as const, minor: add(rows, "minor"), spent: add(rows, "spent") }]
      : [];
  const percent = new Intl.NumberFormat(locale, { style: "percent" });
  const shareText = (share: number) =>
    share < 0.01 ? `<${percent.format(0.01)}` : percent.format(share);
  const toRows = (
    rows: Array<{ name?: string; icon: MoneyCategoryIcon; minor: number; spent: number }>,
  ): MoneyCategoryRow[] => {
    let end = 0;
    return rows.map(({ name, icon, minor, spent }) => {
      const share = spent && spent / allSpent;
      const start = end;
      end += share * 100;
      return {
        name,
        icon,
        amount: money(minor),
        percent: share ? shareText(share) : undefined,
        start,
        length: share * 100,
      };
    });
  };
  const earlierTotal = earlier
    ? sum(earlier.categories.map(({ amount }) => minorUnits(amount, currency)))
    : 0;
  const names = (dates: MoneySpending["periods"][number]) =>
    dates.categories
      .map(({ name }) => name)
      .sort()
      .join("\n");
  const comparable =
    earlier &&
    // A subtitle names the categories a card is limited to. Months limited to others do not compare.
    (!subtitle || names(period) === names(earlier)) &&
    earlierTotal > 0 &&
    isFullMonth(period) &&
    isFullMonth(earlier) &&
    nextDay(earlier.to) === period.from;
  const change = comparable
    ? Math.round(((total - earlierTotal) / earlierTotal) * 1000) / 1000 || 0
    : 0;
  return {
    label: isFullMonth(period)
      ? dateText(period.from, locale, known, { month: "long" })
      : rangeText(period, locale, known),
    range: rangeText(period, locale, known),
    total: money(total),
    /** The total while it still counts up, `part` being how much of it is counted. */
    totalAt: (part: number) => money(Math.round(total * part)),
    change: comparable
      ? {
          // iOS ignores the number format's own sign option. The left-to-right mark keeps the plus
          // in front in Arabic and Hebrew, as that option does.
          percent: `${change > 0 ? "\u200E+" : ""}${new Intl.NumberFormat(locale, {
            style: "percent",
            maximumFractionDigits: 1,
          }).format(change)}`,
          from: dateText(earlier.from, locale, known, { month: "short" }),
        }
      : undefined,
    cardRows: toRows([
      ...named.slice(0, TOP_CATEGORIES),
      ...other([...named.slice(TOP_CATEGORIES), ...unnamed]),
    ]),
    rows: toRows([...named, ...other(unnamed)]),
    pending: period.pending ? isolated(money(minorUnits(period.pending, currency))) : undefined,
    largest: transactionRows(period.largest ?? [], currency, locale, known),
  };
}

/** The card as plain lines, its heading first, with the year in every date: it is read later too. */
function cardLines({ card, currency }: MoneyBlock): string[] {
  const rowLine = ({ name, detail, amount }: MoneyRow) =>
    `${name}${detail ? ` (${detail})` : ""}: ${amount}`;
  if (card.type !== "spending") {
    const { total, rows } = moneyList(card, currency, "en-US", null);
    const heading =
      card.type === "balances" ? `Balances: ${total}` : `Transactions: ${card.subtitle}`;
    return [heading, ...rows.map(rowLine)];
  }
  return card.periods.flatMap((_, back) => {
    const spending = moneySpending(card, currency, "en-US", back, null);
    return [
      `Spending${card.subtitle ? ` (${card.subtitle})` : ""}, ${spending.range}: ${spending.total}`,
      ...spending.rows.map(({ name = "Other", amount }) => `${name}: ${amount}`),
      ...(spending.pending ? [`Pending, not in the total: ${spending.pending}`] : []),
      ...(spending.largest.length ? ["Largest transactions:"] : []),
      ...spending.largest.map(rowLine),
    ];
  });
}

/** A card's stored lines, or the same lines written now for a card taken from a call. */
export function moneyTextLines(block: Record<string, unknown>): string[] {
  const stored = MoneyBlock.shape.lines.safeParse(block.lines).data;
  if (stored) return stored;
  const parsed = MoneyBlock.safeParse(block);
  return parsed.success
    ? cardLines(parsed.data).flatMap((line) => flatProductText(line) ?? [])
    : [];
}

/** The server puts the lines on each card it posts or sends, so an app only reads them. */
export const withMoneyLines = (block: MessageBlock): MessageBlock =>
  block.kind === "money" ? { ...block, lines: moneyTextLines(block) } : block;
