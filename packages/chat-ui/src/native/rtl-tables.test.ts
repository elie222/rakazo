import { describe, expect, it } from "vitest";
import { reorderRtlTables, separateTables } from "./rtl-tables";

describe("reorderRtlTables", () => {
  it("reverses columns and right-aligns unspecified columns for a Persian table", () => {
    const markdown = [
      "| منبع | آخرین تاریخ محتوا |",
      "|---|---|",
      "| The Hacker News | ۵ دسامبر |",
      "| CISA KEV | نسخهٔ ۲۰۲۶.۱۲.۰۴ |",
    ].join("\n");

    expect(reorderRtlTables(markdown, false)).toBe(
      [
        "| آخرین تاریخ محتوا | منبع |",
        "| ---: | ---: |",
        "| ۵ دسامبر | The Hacker News |",
        "| نسخهٔ ۲۰۲۶.۱۲.۰۴ | CISA KEV |",
      ].join("\n"),
    );
  });

  it("reverses only RTL tables in a mixed-direction message", () => {
    const markdown = [
      "Summary:",
      "",
      "| שם | כמות |",
      "| :--- | :---: |",
      "| תפוח | 5 |",
      "",
      "| Item | Qty |",
      "| --- | ---: |",
      "| Apple | 5 |",
    ].join("\n");

    expect(reorderRtlTables(markdown, false)).toBe(
      [
        "Summary:",
        "",
        "| כמות | שם |",
        "| :---: | :--- |",
        "| 5 | תפוח |",
        "",
        "| Item | Qty |",
        "| --- | ---: |",
        "| Apple | 5 |",
      ].join("\n"),
    );
  });

  it("leaves tables inside fenced code blocks untouched", () => {
    const markdown = [
      "```markdown",
      "| منبع | آخرین تاریخ محتوا |",
      "|---|---|",
      "| The Hacker News | ۵ دسامبر |",
      "```",
    ].join("\n");

    expect(reorderRtlTables(markdown, false)).toBe(markdown);
  });

  it("preserves escaped pipes, inline code pipes, short rows, and blockquote prefixes", () => {
    const markdown = [
      "> | [منبع](https://example.test) | یادداشت | توضیح |",
      "> | --- | --- | --- |",
      "> | `a | b` | الف \\| ب |",
    ].join("\n");

    expect(reorderRtlTables(markdown, false)).toBe(
      [
        "> | توضیح | یادداشت | [منبع](https://example.test) |",
        "> | ---: | ---: | ---: |",
        "> |  | الف \\| ب | `a | b` |",
      ].join("\n"),
    );
  });

  it("falls back to body rows when headers have no letters", () => {
    const markdown = ["| # | 1 |", "| --- | --- |", "| ۱ | العربية |"].join("\n");

    expect(reorderRtlTables(markdown, false)).toBe(
      ["| 1 | # |", "| ---: | ---: |", "| العربية | ۱ |"].join("\n"),
    );
  });

  it("only reverses tables that differ from a native RTL layout", () => {
    const rtl = "| منبع | تاریخ |\n| --- | --- |\n| خبر | دیروز |";
    const ltr = "| Source | Date |\n| --- | --- |\n| News | Yesterday |";

    expect(reorderRtlTables(rtl, true)).toBe(rtl);
    expect(reorderRtlTables(ltr, true)).toBe(
      "| Date | Source |\n| :--- | :--- |\n| Yesterday | News |",
    );
  });

  it("does not treat a longer backtick run as closing an unmatched shorter backtick", () => {
    const markdown = [
      "| قیمت | کد | توضیح |",
      "| --- | --- | --- |",
      "| `100 | ``a | b`` | یادداشت |",
    ].join("\n");

    expect(reorderRtlTables(markdown, false)).toBe(
      ["| توضیح | کد | قیمت |", "| ---: | ---: | ---: |", "| یادداشت | ``a | b`` | `100 |"].join(
        "\n",
      ),
    );
  });
});

describe("separateTables", () => {
  const table = ["| Column A | Column B |", "|---|---|", "| a | b |"];

  it("starts a table that directly follows a paragraph line on its own block", () => {
    expect(separateTables(["**Summary**", ...table].join("\n"))).toBe(
      ["**Summary**", "", ...table].join("\n"),
    );
    expect(separateTables(["> Totals", ...table.map((row) => `> ${row}`)].join("\n"))).toBe(
      ["> Totals", ">", ...table.map((row) => `> ${row}`)].join("\n"),
    );
    // A pipe in prose does not make the line a table row.
    expect(separateTables(["**Summary | totals**", ...table].join("\n"))).toBe(
      ["**Summary | totals**", "", ...table].join("\n"),
    );
  });

  it("leaves tables that already start a block, and look-alikes, unchanged", () => {
    for (const markdown of [
      ["**Summary**", "", ...table],
      ["## Summary", ...table],
      ["- item", ...table],
      ["---", ...table],
      ["| Earlier | Table |", "|---|---|", ...table],
      ["| Earlier | Table |", "|---|---|", "Row without pipes", ...table],
      ["```", "Summary", ...table, "```"],
      ["- ~~~markdown", "  Summary", ...table.map((row) => `  ${row}`), "  ~~~"],
      ["1. ```", "   Summary", ...table.map((row) => `   ${row}`), "   ```"],
      ["Example:", "", "    Summary", ...table.map((row) => `    ${row}`)],
      ["Summary", "| Column A | Column B |", "|---|---|---|"],
      ["> Totals", ...table],
    ]) {
      expect(separateTables(markdown.join("\n"))).toBe(markdown.join("\n"));
    }
  });
});
