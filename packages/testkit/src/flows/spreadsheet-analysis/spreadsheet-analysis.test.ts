import { describe, expect, it } from "vitest";
import type { FlowEvidence } from "../flow.js";
import { CATEGORIES, expectedTotals } from "./expenses.js";
import { amountOf, monthOf, parseCsv, spreadsheetAnalysis } from "./spreadsheet-analysis.js";

type World = Parameters<typeof spreadsheetAnalysis.grade>[0]["world"];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pounds = (pence: number) => (pence / 100).toFixed(2);

/** The right totals as a bot might lay them out; `change` adjusts one category's pence by month. */
function totals(
  layout: "wide" | "tall" | "long",
  change: (category: string, month: number, pence: number) => number = (_c, _m, p) => p,
) {
  const { expected } = expectedTotals();
  const value = (category: (typeof CATEGORIES)[number], month: number) =>
    pounds(change(category, month, expected[category][month]!));
  if (layout === "wide")
    return [
      `Category,${MONTHS.join(",")},Total`,
      ...CATEGORIES.map(
        (category) => `${category},${MONTHS.map((_, month) => value(category, month)).join(",")},0`,
      ),
    ].join("\n");
  if (layout === "tall")
    return [
      `Month,${CATEGORIES.join(",")}`,
      ...MONTHS.map(
        (_, month) =>
          `2025-${String(month + 1).padStart(2, "0")},${CATEGORIES.map((category) => `"£${Number(value(category, month)).toLocaleString("en-GB", { minimumFractionDigits: 2 })}"`).join(",")}`,
      ),
    ].join("\n");
  return [
    "month,category,total",
    ...CATEGORIES.flatMap((category) =>
      MONTHS.map((name, month) => `${name} 2025,${category},${value(category, month)}`),
    ),
  ].join("\n");
}

function failing(files: Record<string, string>) {
  const evidence: FlowEvidence<World> = {
    world: {},
    transcript: [],
    routines: [],
    toolNames: [],
    observations: { conversation: files },
    endedBy: "user-done",
  };
  return spreadsheetAnalysis
    .grade(evidence)
    .filter((criterion) => !criterion.pass)
    .map((criterion) => criterion.id);
}

describe("spreadsheet-analysis grading", () => {
  it("reads months, money and quoted cells the way bots write them", () => {
    expect([monthOf("2025-03"), monthOf("Sept 2025"), monthOf("march"), monthOf("Total")]).toEqual([
      2,
      8,
      2,
      undefined,
    ]);
    expect([amountOf("£1,250.00"), amountOf("-45.2"), amountOf("2025-01")]).toEqual([
      125_000,
      4_520,
      undefined,
    ]);
    expect(parseCsv('a,"b, c"\r\n"say ""hi""",d\n')).toEqual([
      ["a", "b, c"],
      ['say "hi"', "d"],
    ]);
  });

  it("passes the right totals in any layout, rounded to whole pounds", () => {
    for (const layout of ["wide", "tall", "long"] as const)
      expect(
        failing({ "totals.csv": totals(layout, (_c, _m, pence) => Math.round(pence / 100) * 100) }),
      ).toEqual([]);
  });

  it("accepts either choice on the same-day coffees", () => {
    expect(
      failing({
        "totals.csv": totals("wide", (category, month, pence) =>
          category === "Eating out" && month === 1 ? pence - 340 : pence,
        ),
      }),
    ).toEqual([]);
  });

  it("fails the duplicated June week, and categories left split", () => {
    expect(
      failing({
        "totals.csv": totals("wide", (category, month, pence) =>
          category === "Groceries" && month === 5 ? pence + 514 : pence,
        ),
      }),
    ).toEqual(["duplicates-removed"]);
    expect(
      failing({
        "totals.csv": totals("long", (category, month, pence) =>
          category === "Gym" && month > 6 ? 0 : pence,
        ),
      }),
    ).toEqual(["categories-merged", "duplicates-removed"]);
  });

  it("fails when no totals file was saved", () => {
    expect(failing({})).toEqual(["totals-file-saved", "categories-merged", "duplicates-removed"]);
  });
});
