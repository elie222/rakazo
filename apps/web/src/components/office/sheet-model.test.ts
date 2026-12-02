import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import {
  cellText,
  columnName,
  MAX_SHEET_CELLS,
  readWorkbook,
  sheetCsv,
  sheetModel,
} from "./sheet-model";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function workbookBytes(build: (book: XLSX.WorkBook) => void): Uint8Array {
  const book = XLSX.utils.book_new();
  build(book);
  return new Uint8Array(XLSX.write(book, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
}

describe("readWorkbook", () => {
  it("reads every sheet with formatted values and merges", async () => {
    const bytes = workbookBytes((book) => {
      const revenue = XLSX.utils.aoa_to_sheet([
        ["Doanh thu theo tỉnh", null],
        ["Hà Nội", 1234567],
      ]);
      revenue["!merges"] = [XLSX.utils.decode_range("A1:B1")];
      revenue.B2!.z = "#,##0";
      XLSX.utils.book_append_sheet(book, revenue, "Doanh thu");
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["Chi phí"]]), "Chi phí");
    });

    const sheets = await readWorkbook(bytes, XLSX_MIME);

    expect(sheets.map((sheet) => sheet.name)).toEqual(["Doanh thu", "Chi phí"]);
    const first = sheets[0];
    if (first?.status !== "ready") throw new Error("expected a ready sheet");
    expect(first.rows[1]).toEqual(["Hà Nội", "1,234,567"]);
    expect(first.merges).toEqual([{ row: 0, column: 0, rows: 1, columns: 2 }]);
  });

  it("decodes a CSV as UTF-8 text", async () => {
    const csv = new TextEncoder().encode("tinh,so_tien\nĐà Nẵng,120000\n");
    const [sheet] = await readWorkbook(csv, "text/csv; charset=utf-8");
    if (sheet?.status !== "ready") throw new Error("expected a ready sheet");
    expect(sheet.rows[1]?.[0]).toBe("Đà Nẵng");
  });

  it("refuses a sheet past the cell limit without reading it", () => {
    const sheet = { "!ref": `A1:A${MAX_SHEET_CELLS + 1}` } as XLSX.WorkSheet;
    expect(sheetModel("Big", sheet, XLSX.utils.decode_range)).toEqual({
      name: "Big",
      status: "too-large",
      cells: MAX_SHEET_CELLS + 1,
    });
  });
});

describe("sheet helpers", () => {
  it("shows a formula when the file carries no cached value", () => {
    expect(cellText({ t: "n", f: "SUM(B3:D3)" } as XLSX.CellObject)).toBe("=SUM(B3:D3)");
    expect(cellText(undefined)).toBe("");
  });

  it("names columns past Z", () => {
    expect([0, 25, 26, 51, 701, 702].map(columnName)).toEqual(["A", "Z", "AA", "AZ", "ZZ", "AAA"]);
  });

  it("quotes CSV values only when needed", () => {
    expect(sheetCsv([["a", 'b "c"', "d,e"]])).toBe('a,"b ""c""","d,e"');
  });
});
