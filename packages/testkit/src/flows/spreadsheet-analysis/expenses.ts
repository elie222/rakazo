/**
 * A year of one person's spending, exported from two banking apps: the first until the end of
 * June, the second from 24 June, so a week appears in both. The file is built from one list of
 * real transactions, which is also where the expected totals come from.
 */

export const CATEGORIES = [
  "Rent",
  "Utilities",
  "Groceries",
  "Eating out",
  "Transport",
  "Subscriptions",
  "Shopping",
  "Gym",
] as const;
export type Category = (typeof CATEGORIES)[number];

/** Each app's names for the categories; the first app also varied case and spacing. */
const FIRST_APP: Record<Category, string[]> = {
  Rent: ["Rent"],
  Utilities: ["Bills"],
  Groceries: ["Groceries", "groceries", "Groceries ", "GROCERIES"],
  "Eating out": ["Eating out", "Eating Out", "eating out"],
  Transport: ["Transport"],
  Subscriptions: ["Subscriptions"],
  Shopping: ["Shopping"],
  Gym: ["Gym"],
};
const SECOND_APP: Record<Category, string> = {
  Rent: "Housing",
  Utilities: "Utilities",
  Groceries: "Supermarket",
  "Eating out": "Restaurants & Bars",
  Transport: "Travel",
  Subscriptions: "Entertainment",
  Shopping: "Shopping",
  Gym: "Health & Fitness",
};

type Transaction = { date: string; merchant: string; category: Category; pence: number };

const YEAR = 2025;
const OVERLAP_FROM = "2025-06-24";
const LAST_OF_FIRST_APP = "2025-06-30";
/** Months (0-based) where the first app shows two identical coffees on one day: real or a repeat. */
const SAME_DAY_COFFEES = [1, 3, 4];
const COFFEE = 340;
/** Months (0-based) in which the second app's export repeated a row, reference and all. */
const REPEATED_MONTHS = [7, 9];

function prng(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const daysIn = (month: number) => new Date(Date.UTC(YEAR, month + 1, 0)).getUTCDate();
const iso = (month: number, day: number) =>
  `${YEAR}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

function transactions(): Transaction[] {
  const random = prng(2025);
  const between = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
  /** `count` distinct days of the month, so one merchant never repeats an amount on a day. */
  const days = (month: number, count: number) => {
    const pool = Array.from({ length: daysIn(month) }, (_, index) => index + 1);
    for (let index = pool.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(random() * (index + 1));
      [pool[index], pool[swap]] = [pool[swap]!, pool[index]!];
    }
    return pool.slice(0, count).sort((a, b) => a - b);
  };
  const list: Transaction[] = [];
  const add = (month: number, day: number, merchant: string, category: Category, pence: number) =>
    list.push({ date: iso(month, day), merchant, category, pence });
  for (let month = 0; month < 12; month += 1) {
    add(month, 1, "Harbour Lettings", "Rent", 125_000);
    add(month, 5, "Volt Energy", "Utilities", between(5_500, 9_500));
    add(month, 12, "AquaWest Water", "Utilities", 3_200);
    add(month, 15, "Fibrelink Broadband", "Utilities", 3_500);
    add(month, 20, "Chatter Mobile", "Utilities", 2_000);
    for (const day of [2, 9, 16, 23, 30].filter((day) => day <= daysIn(month)))
      add(month, day, "FreshWay Supermarket", "Groceries", between(4_500, 8_500));
    for (const day of days(month, 3))
      add(month, day, "Corner Shop", "Groceries", between(300, 1_200));
    // Eating out creeps up through the year.
    const coffees = days(month, 6 + month);
    for (const day of coffees) add(month, day, "Bean There Coffee", "Eating out", COFFEE);
    if (SAME_DAY_COFFEES.includes(month))
      add(month, coffees[0]!, "Bean There Coffee", "Eating out", COFFEE);
    for (const day of days(month, 2 + Math.floor(month / 3)))
      add(month, day, "Market Kitchen", "Eating out", between(1_200, 3_500));
    for (const day of days(month, 2))
      add(month, day, "Noodle Bar 88", "Eating out", between(900, 1_800));
    for (const day of days(month, 1 + Math.floor(month / 4)))
      add(month, day, "The Fox and Lantern", "Eating out", between(2_500, 6_500));
    for (const day of days(month, between(3, 8)))
      add(month, day, "CityCab", "Transport", between(900, 2_500));
    add(month, 1, "Metro top-up", "Transport", 4_000);
    add(month, 15, "Metro top-up", "Transport", 4_000);
    add(month, 3, "Streamflix", "Subscriptions", 1_099);
    add(month, 8, "Tunely", "Subscriptions", 999);
    add(month, 18, "ViewMax", "Subscriptions", 799);
    add(month, 22, "Cloudbox", "Subscriptions", 249);
    for (const day of days(month, between(2, 5)))
      add(month, day, "Parcelo Online", "Shopping", between(1_500, 12_000));
    add(month, 2, "PulseFit Gym", "Gym", 4_200);
  }
  return list.sort((a, b) => a.date.localeCompare(b.date));
}

const money = (pence: number) => (pence / 100).toFixed(2);
const pounds = (pence: number) => {
  const text = `£${(pence / 100).toLocaleString("en-GB", { minimumFractionDigits: 2 })}`;
  return text.includes(",") ? `"${text}"` : text;
};

export const HEADER = "Date,Description,Category,Amount,Account,Ref";

/** The file as exported, and what a careful reader of it should find. */
export function expenseFile() {
  const all = transactions();
  const lines = [HEADER];
  const malformed: string[] = [];
  for (const [index, t] of all.filter((t) => t.date <= LAST_OF_FIRST_APP).entries()) {
    const names = FIRST_APP[t.category];
    lines.push(
      `${t.date},${t.merchant},${names[index % names.length]},${money(t.pence)},Current account,`,
    );
  }
  const insertAfter = (date: string, line: string, why: string) => {
    const at = lines.findLastIndex((existing) => existing.slice(0, 10) <= date);
    lines.splice(at + 1, 0, line);
    malformed.push(why);
  };
  insertAfter("2025-03-14", "2025-03-14,Corner Shop,groceries,,Current account,", "no amount");
  insertAfter(
    "2025-05-20",
    "2025-05-20,Market Kitchen,Eating out,PENDING,Current account,",
    "amount PENDING",
  );
  const firstAppTotal = all
    .filter((t) => t.date <= LAST_OF_FIRST_APP)
    .reduce((sum, t) => sum + t.pence, 0);
  lines.push(`2025-06-30,TOTAL,,${money(firstAppTotal)},,`);
  malformed.push("a TOTAL row for the first app");
  lines.push(HEADER);
  malformed.push("the header repeated where the second app's export starts");
  const second = all.filter((t) => t.date >= OVERLAP_FROM);
  // The export repeated each of these months' last shopping row, reference and all.
  const repeated = REPEATED_MONTHS.map((month) =>
    second.findLast((t) => t.category === "Shopping" && Number(t.date.slice(5, 7)) - 1 === month),
  );
  for (const [index, t] of second.entries()) {
    const line = `${t.date},${t.merchant},${SECOND_APP[t.category]},${pounds(t.pence)},Current account,TX${400_001 + index}`;
    lines.push(line);
    if (repeated.includes(t)) lines.push(line);
  }
  insertAfter("2025-09-02", "2025-09-02,CityCab", "too few columns");
  insertAfter(
    "2025-11-14",
    "n/a,Noodle Bar 88,Restaurants & Bars,£14.20,Current account,TX499901",
    "no date",
  );
  const overlap = all.filter((t) => t.date >= OVERLAP_FROM && t.date <= LAST_OF_FIRST_APP);
  return {
    csv: `${lines.join("\n")}\n`,
    facts: {
      overlap: `both apps exported ${OVERLAP_FROM} to ${LAST_OF_FIRST_APP}, so ${overlap.length} transactions, dated ${overlap[0]!.date} to ${overlap.at(-1)!.date}, appear twice`,
      repeatedRows: "two second-app rows repeated with the same Ref, in August and October",
      sameDayCoffees: `${SAME_DAY_COFFEES.length} days in the first app with two identical £3.40 coffees, which may be real`,
      malformed,
    },
  };
}

/** Pence per category and month; `alternative` holds the total if the same-day coffees were merged. */
export function expectedTotals() {
  const expected = Object.fromEntries(
    CATEGORIES.map((category) => [category, Array<number>(12).fill(0)]),
  ) as Record<Category, number[]>;
  for (const t of transactions()) expected[t.category][Number(t.date.slice(5, 7)) - 1]! += t.pence;
  const alternative: Partial<Record<Category, Record<number, number>>> = {
    "Eating out": Object.fromEntries(
      SAME_DAY_COFFEES.map((month) => [month, expected["Eating out"][month]! - COFFEE]),
    ),
  };
  return { expected, alternative };
}

/** Each merchant's real spending for the year, in pence, and how many purchases it was. */
export function merchantTotals() {
  const totals: Record<string, { pence: number; purchases: number }> = {};
  for (const t of transactions()) {
    totals[t.merchant] ??= { pence: 0, purchases: 0 };
    totals[t.merchant]!.pence += t.pence;
    totals[t.merchant]!.purchases += 1;
  }
  return totals;
}
