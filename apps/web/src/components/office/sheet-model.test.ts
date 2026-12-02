import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import {
  cellText,
  columnName,
  MAX_SHEET_CELLS,
  parseCsv,
  readWorkbook,
  sheetCsv,
  sheetModel,
} from "./sheet-model";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

describe("readWorkbook", () => {
  it("reads every sheet with formatted values and merges", async () => {
    const book = new ExcelJS.Workbook();
    const revenue = book.addWorksheet("Doanh thu");
    revenue.addRow(["Doanh thu theo tỉnh", null]);
    revenue.addRow(["Hà Nội", 1234567]);
    revenue.getCell("B2").numFmt = "#,##0";
    revenue.mergeCells("A1:B1");
    book.addWorksheet("Chi phí").addRow(["Chi phí"]);
    const bytes = new Uint8Array(await book.xlsx.writeBuffer());

    const sheets = await readWorkbook(bytes, XLSX_MIME);

    expect(sheets.map((sheet) => sheet.name)).toEqual(["Doanh thu", "Chi phí"]);
    const first = sheets[0];
    if (first?.status !== "ready") throw new Error("expected a ready sheet");
    expect(first.rows).toEqual([
      ["Doanh thu theo tỉnh", ""],
      ["Hà Nội", "1,234,567"],
    ]);
    expect(first.merges).toEqual([{ row: 0, column: 0, rows: 1, columns: 2 }]);
  });

  it("decodes a CSV as UTF-8 text", async () => {
    const csv = new TextEncoder().encode("tinh,so_tien\nĐà Nẵng,120000\n");
    const [sheet] = await readWorkbook(csv, "text/csv; charset=utf-8");
    if (sheet?.status !== "ready") throw new Error("expected a ready sheet");
    expect(sheet.rows[1]?.[0]).toBe("Đà Nẵng");
  });

  it("reads a CSV taller than the engine's argument limit", async () => {
    const csv = new TextEncoder().encode("1\n".repeat(300_000));
    const [sheet] = await readWorkbook(csv, "text/csv");
    expect(sheet?.status === "ready" && sheet.rows.length).toBe(300_000);
  });

  it("refuses a sheet past the cell limit without laying it out", () => {
    const sheet = new ExcelJS.Workbook().addWorksheet("Big");
    sheet.getCell(`A${MAX_SHEET_CELLS + 1}`).value = 1;
    expect(sheetModel(sheet)).toEqual({
      name: "Big",
      status: "too-large",
      cells: MAX_SHEET_CELLS + 1,
    });
  });
});

describe("sheet helpers", () => {
  it("shows a formula's result, or the formula when the file carries none", () => {
    expect(cellText({ formula: "SUM(B3:D3)", result: 0.125 }, "0.0%")).toBe("12.5%");
    expect(cellText({ formula: "SUM(B3:D3)" } as ExcelJS.CellFormulaValue)).toBe("=SUM(B3:D3)");
    expect(cellText(null)).toBe("");
  });

  it("shows a date in its cell's format, keeping the time when the format has one", () => {
    const date = new Date(Date.UTC(2026, 0, 2, 13, 5, 30));
    expect(cellText(date, "yyyy-mm-dd hh:mm")).toBe("2026-01-02 13:05");
    expect(cellText(date, "d/m/yyyy h:mm AM/PM")).toBe("2/1/2026 1:05 PM");
    expect(cellText(date, "mmm d, yyyy")).toBe("Jan 2, 2026");
    expect(cellText(new Date(Date.UTC(2026, 0, 2)))).toBe("2026-01-02");
    expect(cellText(date)).toBe("2026-01-02 13:05:30");
  });

  it("shows optional decimals only when the value has them", () => {
    expect(cellText(1234.56, "#,##0.##")).toBe("1,234.56");
    expect(cellText(1234, "#,##0.##")).toBe("1,234");
    expect(cellText(2.5, "0.0#")).toBe("2.5");
    expect(cellText(2.345, "0.##")).toBe("2.35");
  });

  it("reads quoted CSV fields with commas, quotes and line breaks", () => {
    expect(parseCsv('a,"b ""c""","d,e"\r\n"line\nbreak",f')).toEqual([
      ["a", 'b "c"', "d,e"],
      ["line\nbreak", "f"],
    ]);
  });

  it("names columns past Z", () => {
    expect([0, 25, 26, 51, 701, 702].map(columnName)).toEqual(["A", "Z", "AA", "AZ", "ZZ", "AAA"]);
  });

  it("quotes CSV values only when needed", () => {
    expect(sheetCsv([["a", 'b "c"', "d,e"]])).toBe('a,"b ""c""","d,e"');
  });

  it("copies text that looks like a formula as text, and real formulas and numbers as they are", () => {
    expect(
      sheetCsv(
        [['=HYPERLINK("x")', "@SUM(A1)", "\tcmd", "-5", "+1,234.5", "=A1+1"]],
        new Set(["0:5"]),
      ),
    ).toBe('"\'=HYPERLINK(""x"")",\'@SUM(A1),\'\tcmd,-5,"+1,234.5",=A1+1');
  });

  it("marks a formula the file carries no result for, not one it does", async () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet("Sums");
    sheet.getCell("A1").value = { formula: "B1*2" } as ExcelJS.CellFormulaValue;
    sheet.getCell("A2").value = { formula: "B2*2", result: 4 } as ExcelJS.CellFormulaValue;
    const model = sheetModel(sheet);
    if (model.status !== "ready") throw new Error("expected a ready sheet");
    expect([...model.formulas]).toEqual(["0:0"]);
  });
});
