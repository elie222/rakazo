import { expect, it } from "vitest";
import { tableDocument } from "./table-document.js";

function table(text: string, { mimeType = "text/csv", cut = false } = {}) {
  const colors = { background: "", foreground: "", mutedForeground: "", border: "" };
  const html = tableDocument({ text, mimeType, cut, rtl: false, colors });
  return JSON.parse(html.match(/const \{rows,cut\}=(.*);/)![1]!) as {
    rows: string[][];
    cut: boolean;
  };
}

it("reads CSV and TSV rows, past a byte order mark and a stray quote", () => {
  expect(table('\uFEFF"name, full",size\nPipe,5" wide')).toEqual({
    rows: [
      ["name, full", "size"],
      ["Pipe", '5" wide'],
    ],
    cut: false,
  });
  expect(table("a,b\tc", { mimeType: "text/tab-separated-values" }).rows).toEqual([["a,b", "c"]]);
});

it("splits a CSV on semicolons only when its titles have no comma between them", () => {
  expect(table('Name;"Preis, netto"\nApfel;1,50').rows).toEqual([
    ["Name", "Preis, netto"],
    ["Apfel", "1,50"],
  ]);
  expect(table('Tags (a; b; c),"Size;\nunit"\nx;y,2').rows).toEqual([
    ["Tags (a; b; c)", "Size;\nunit"],
    ["x;y", "2"],
  ]);
  expect(table('Size 5",Note\n1,"a;b"').rows[0]).toEqual(['Size 5"', "Note"]);
  expect(table('"The ""A;B"" test",Note\n1,2').rows[0]).toEqual(['The "A;B" test', "Note"]);
});

it("gives every column a title cell", () => {
  expect(table("Statement\n1,2,3").rows[0]).toEqual(["Statement", "", ""]);
  expect(table("").rows).toEqual([]);
});

it("leaves out the row a cut splits, but never the only one", () => {
  expect(table("a,b\n1,2\n3", { cut: true })).toEqual({
    rows: [
      ["a", "b"],
      ["1", "2"],
    ],
    cut: true,
  });
  expect(table("a,b", { cut: true }).rows).toEqual([["a", "b"]]);
});

it("stops at 2,000 rows below the titles and says so", () => {
  expect(table("n\n".repeat(2_001))).toMatchObject({ cut: false });
  const tall = table("n\n".repeat(50_000));
  expect(tall.rows).toHaveLength(2_001);
  expect(tall.cut).toBe(true);
});

it("handles MIME parameters and caps wide rows and total cells", () => {
  expect(table("a,b\n1,2", { mimeType: "text/csv; charset=utf-8" }).rows).toEqual([
    ["a", "b"],
    ["1", "2"],
  ]);
  const wide = table(`h\n${",".repeat(500)}`);
  expect(wide.rows[0]).toHaveLength(200);
  expect(wide.rows[1]).toHaveLength(200);
  expect(wide.cut).toBe(true);

  const dense = table(`${"1,".repeat(199)}1\n`.repeat(300));
  expect(dense.rows).toHaveLength(200);
  expect(dense.cut).toBe(true);
});

it("keeps file text from closing the script", () => {
  const colors = { background: "", foreground: "", mutedForeground: "", border: "" };
  const input = { mimeType: "text/csv", cut: false, rtl: false, colors };
  expect(tableDocument({ ...input, text: "</script><b>" }).match(/<\/script>/g)).toHaveLength(1);
});
