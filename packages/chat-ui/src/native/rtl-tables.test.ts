import { describe, expect, it } from "vitest";
import { reorderRtlTables } from "./rtl-tables";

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

it("resumes table layout when a quoted code block closes or its quote ends", () => {
  const table = "| א | ב |\n| --- | --- |";
  const closed = "> ~~~\n> code\n>~~~";
  expect(reorderRtlTables(`${closed}\n> | א | ב |\n> | --- | --- |`, false)).toBe(
    `${closed}\n> | ב | א |\n> | ---: | ---: |`,
  );
  for (const block of [closed, "> ~~~\n> code"]) {
    expect(reorderRtlTables(`${block}\n\n${table}`, false)).toBe(
      `${block}\n\n| ב | א |\n| ---: | ---: |`,
    );
  }
});

it("keeps code intact when indentation changes between nested quote markers", () => {
  const code = "> > ~~~\n>  > code\n> > | א | ב |\n> > | --- | --- |\n> > ~~~";
  expect(reorderRtlTables(code, false)).toBe(code);
});
