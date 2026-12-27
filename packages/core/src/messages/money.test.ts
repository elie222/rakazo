import type { MoneySpending } from "@rakazo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { moneyList, moneySpending, moneyTextLines } from "./money.js";

type Period = MoneySpending["periods"][number];
type Category = Period["categories"][number];

const category = (name: string, amount: number, icon: Category["icon"] = "home"): Category => ({
  name,
  amount,
  icon,
});
const october: Period = {
  from: "2026-10-01",
  to: "2026-10-31",
  categories: [category("Rent", 1000)],
};
const november: Period = {
  from: "2026-11-01",
  to: "2026-11-30",
  categories: [category("Rent", 1076)],
};
const spending = (periods: Period[], back = 0, currency = "USD") =>
  moneySpending({ periods }, currency, "en-US", back);

beforeEach(() => vi.useFakeTimers({ now: new Date("2026-12-24T12:00:00Z") }));
afterEach(() => vi.useRealTimers());

describe("moneySpending", () => {
  it("adds amounts without floating point drift", () => {
    const categories = [category("A", 0.1), category("B", 0.2), category("C", 1.01)];
    expect(spending([{ ...november, categories }]).total).toBe("$1.31");
    expect(spending([{ ...november, categories: [category("A", 1500)] }], 0, "JPY").total).toBe(
      "¥1,500",
    );
  });

  it("folds everything past the largest four into the last row, whatever their icon", () => {
    const categories = [
      category("Education", 500, "other"),
      category("Fuel", 10),
      category("Rent", 100),
      category("Food", 90),
      category("Clothes", 80),
      category("Films", 70),
    ];
    const card = spending([{ ...november, categories }]);
    expect(card.cardRows.map(({ name, amount }) => [name, amount])).toEqual([
      ["Education", "$500.00"],
      ["Rent", "$100.00"],
      ["Food", "$90.00"],
      ["Clothes", "$80.00"],
      [undefined, "$80.00"],
    ]);
    expect(card.rows.map(({ name }) => name)).toEqual([
      "Education",
      "Rent",
      "Food",
      "Clothes",
      "Films",
      "Fuel",
    ]);
  });

  it("adds what the service leaves unnamed to the last row, however large, and names no second Other", () => {
    const { name: _, ...unnamed } = category("", 900, "other");
    const categories = [
      unnamed,
      { ...unnamed, amount: 50 },
      ...[500, 400, 300, 200, 100].map((amount) => category(`${amount}`, amount)),
    ];
    const block = { ...november, categories };
    const amounts = (rows: ReturnType<typeof spending>["rows"]) =>
      rows.map(({ name, amount }) => [name, amount]);
    const card = spending([block]);
    expect(card.total).toBe("$2,450.00");
    expect(amounts(card.cardRows)).toEqual([
      ["500", "$500.00"],
      ["400", "$400.00"],
      ["300", "$300.00"],
      ["200", "$200.00"],
      [undefined, "$1,050.00"],
    ]);
    expect(amounts(card.rows)).toEqual([
      ...amounts(card.cardRows.slice(0, 4)),
      ["100", "$100.00"],
      [undefined, "$950.00"],
    ]);
    const text = moneyTextLines({
      kind: "money",
      currency: "USD",
      card: { type: "spending", periods: [block] },
    });
    expect(text.at(-1)).toBe("Other: $950.00");
  });

  it("compares months of a filtered card only when both list the same categories", () => {
    const change = (names: string[]) =>
      moneySpending(
        {
          type: "spending",
          subtitle: "Food and films",
          periods: [
            { ...november, categories: [category("Films", 20), category("Food", 90)] },
            { ...october, categories: names.map((name) => category(name, 50)) },
          ],
        } as Parameters<typeof moneySpending>[0],
        "USD",
        "en",
      ).change?.percent;
    expect(change(["Food", "Films"])).toContain("10%");
    expect(change(["Food"])).toBeUndefined();
  });

  it("keeps a refunded category in the rows and out of the ring", () => {
    const categories = [category("Rent", 75), category("Food", 25), category("Clothes", -20)];
    const card = spending([{ ...november, categories }]);
    expect(card.total).toBe("$80.00");
    expect(
      card.cardRows.map(({ amount, percent, start, length }) => [amount, percent, start, length]),
    ).toEqual([
      ["$75.00", "75%", 0, 75],
      ["$25.00", "25%", 75, 25],
      ["-$20.00", undefined, 100, 0],
    ]);
  });

  it("gives a category the same share in the ring and the list when Other holds a refund", () => {
    const amounts = [100, 100, 100, 100, 50, -50];
    const categories = amounts.map((amount, index) => category(`${index}`, amount));
    const { cardRows, rows } = spending([{ ...november, categories }]);
    expect(cardRows.map(({ percent }) => percent)).toEqual(["22%", "22%", "22%", "22%", "11%"]);
    expect(rows[0]!.percent).toBe("22%");
  });

  it("never rounds a share that is there down to 0%", () => {
    const categories = [category("Rent", 995), category("Food", 4), category("Films", 1)];
    const { rows } = spending([{ ...november, categories: [...categories, category("Fuel", 0)] }]);
    expect(rows.map(({ percent }) => percent)).toEqual(["100%", "<1%", "<1%", undefined]);
  });

  it("opens on the newest period in any order and leaves pending out of the total", () => {
    const periods = [october, { ...november, pending: 12.5 }];
    expect(spending(periods)).toMatchObject({
      label: "November",
      range: "Nov 1 – Nov 30",
      total: "$1,076.00",
      pending: "\u2068$12.50\u2069",
      change: { percent: "\u200E+7.6%", from: "Oct" },
    });
    expect(spending(periods, 1)).toMatchObject({
      label: "October",
      change: undefined,
    });
  });

  it.each([
    [924, "-7.6%"],
    [1000, "0%"],
    [1000.1, "0%"],
    [999.9, "0%"],
  ])("signs a change from 1000 to %d as %s", (amount, percent) => {
    const later = { ...november, categories: [category("Rent", amount)] };
    expect(spending([october, later]).change?.percent).toBe(percent);
  });

  it.each<[string, Period, Period]>([
    ["an unfinished month", november, { ...november, from: "2026-12-01", to: "2026-12-24" }],
    ["months that do not touch", october, { ...november, from: "2026-12-01", to: "2026-12-31" }],
    [
      "an earlier month with nothing spent",
      { ...october, categories: [category("A", 0)] },
      november,
    ],
  ])("gives no change for %s", (_, earlier, later) => {
    expect(spending([earlier, later]).change).toBeUndefined();
  });

  it("names a period that is not a month by its dates, with the year when it is another one", () => {
    expect(spending([{ ...november, from: "2025-12-29", to: "2026-01-04" }]).label).toBe(
      "Dec 29, 2025 – Jan 4",
    );
    expect(spending([{ ...november, to: "2026-11-07" }]).label).toBe("Nov 1 – Nov 7");
  });
});

it("totals balances with debts taken off", () => {
  expect(
    moneyList(
      {
        type: "balances",
        accounts: [
          { name: "Everyday ··0001", type: "Checking", amount: 250.1 },
          { name: "Card", amount: -100.05 },
        ],
      },
      "USD",
      "en-US",
    ),
  ).toEqual({
    total: "$150.05",
    rows: [
      { name: "Everyday ··0001", detail: "Checking", amount: "$250.10" },
      { name: "Card", detail: "", amount: "-$100.05" },
    ],
  });
});

it("marks money coming in", () => {
  const paid = {
    name: "Example Shop",
    amount: 5,
    date: "2026-11-27",
    account: "Card ··0002",
  };
  expect(
    moneyList(
      {
        type: "transactions",
        subtitle: "November",
        transactions: [paid, { name: "Salary", amount: -900, date: "2026-11-28" }],
      },
      "USD",
      "en-US",
    ).rows,
  ).toEqual([
    { name: "Example Shop", detail: "Card ··0002 · \u2068Nov\u00A027\u2069", amount: "$5.00" },
    { name: "Salary", detail: "\u2068Nov\u00A028\u2069", amount: "+$900.00" },
  ]);
});

describe("moneyTextLines", () => {
  it("writes every period, newest first", () => {
    const largest = [{ name: "Example\nHomes", amount: 1050, date: "2026-11-01" }];
    const card = { type: "spending", periods: [october, { ...november, pending: 3, largest }] };
    expect(moneyTextLines({ kind: "money", currency: "USD", card })).toEqual([
      "Spending, Nov 1, 2026 – Nov 30, 2026: $1,076.00",
      "Rent: $1,076.00",
      "Pending, not in the total: $3.00",
      "Largest transactions:",
      "Example Homes (Nov 1, 2026): $1,050.00",
      "Spending, Oct 1, 2026 – Oct 31, 2026: $1,000.00",
      "Rent: $1,000.00",
    ]);
  });

  it("names the categories a card is limited to, and no pending line when it is zero", () => {
    const card = { type: "spending", subtitle: "Rent", periods: [{ ...november, pending: 0 }] };
    expect(moneyTextLines({ kind: "money", currency: "USD", card })).toEqual([
      "Spending (Rent), Nov 1, 2026 – Nov 30, 2026: $1,076.00",
      "Rent: $1,076.00",
    ]);
  });

  it("skips a malformed stored card", () => {
    expect(moneyTextLines({ kind: "money", currency: "USD" })).toEqual([]);
  });

  it("gives a stored card's lines as they are, whatever else a later version put in the card", () => {
    const lines = ["Spending, Nov 1, 2026: $5.00"];
    const card = { type: "loans", rates: [4] };
    expect(moneyTextLines({ kind: "money", currency: "USD", card, lines })).toEqual(lines);
  });
});
