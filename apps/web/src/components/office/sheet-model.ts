import type { CellValue, Worksheet } from "exceljs";

/** Past this a sheet is refused rather than laid out; it still downloads. */
export const MAX_SHEET_CELLS = 1_000_000;

const DEFAULT_COLUMN_PX = 112;
const MIN_COLUMN_PX = 48;
const MAX_COLUMN_PX = 420;

export type SheetMerge = { row: number; column: number; rows: number; columns: number };

export type SheetModel =
  | {
      name: string;
      status: "ready";
      rows: string[][];
      columnWidths: number[];
      merges: SheetMerge[];
    }
  | { name: string; status: "too-large"; cells: number };

/** Every sheet in a workbook, as text the grid can lay out. */
export async function readWorkbook(bytes: Uint8Array, mimeType: string): Promise<SheetModel[]> {
  if (isCsv(mimeType)) {
    // A CSV is text: decoding it here keeps Vietnamese and other UTF-8 text intact.
    return [rowsModel("Sheet1", parseCsv(new TextDecoder("utf-8").decode(bytes)))];
  }
  const { default: ExcelJS } = await import("exceljs");
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(bytes.slice().buffer);
  return book.worksheets.map(sheetModel);
}

export function sheetModel(sheet: Worksheet): SheetModel {
  const rowCount = sheet.rowCount;
  const columnCount = sheet.columnCount;
  const cells = rowCount * columnCount;
  if (cells > MAX_SHEET_CELLS) return { name: sheet.name, status: "too-large", cells };

  const rows: string[][] = [];
  for (let row = 1; row <= rowCount; row += 1) {
    const source = sheet.getRow(row);
    const values: string[] = [];
    for (let column = 1; column <= columnCount; column += 1) {
      const cell = source.getCell(column);
      // Cells under a merge repeat its value; only the merge's first cell shows it.
      values.push(cell.isMerged && cell.master !== cell ? "" : cellText(cell.value, cell.numFmt));
    }
    rows.push(values);
  }

  const columnWidths = Array.from({ length: columnCount }, (_, index) => {
    const characters = sheet.getColumn(index + 1).width;
    return clampWidth(characters ? characters * 7 + 12 : DEFAULT_COLUMN_PX);
  });

  const merges = ((sheet.model as { merges?: string[] }).merges ?? []).flatMap((ref) => {
    const merge = decodeRange(ref);
    return merge ? [merge] : [];
  });

  return { name: sheet.name, status: "ready", rows, columnWidths, merges };
}

/** What Excel shows in a cell: its value in the cell's number format, or a formula's result. */
export function cellText(value: CellValue, numFmt?: string): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "number") return formatNumber(value, numFmt);
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if ("richText" in value) return value.richText.map((part) => part.text).join("");
  if ("hyperlink" in value) return String(value.text);
  if ("error" in value) return String(value.error);
  if ("formula" in value || "sharedFormula" in value) {
    const formula = "formula" in value ? value.formula : value.sharedFormula;
    return value.result === undefined ? `=${formula}` : cellText(value.result as CellValue, numFmt);
  }
  return "";
}

/** The common Excel number formats: grouping, fixed decimals and percentages. */
function formatNumber(value: number, numFmt = "General"): string {
  if (numFmt === "General") return String(value);
  const decimals = /0\.(0+)/.exec(numFmt)?.[1]?.length ?? 0;
  if (numFmt.includes("%")) return `${(value * 100).toFixed(decimals)}%`;
  if (numFmt.includes("#,##0")) {
    return value.toLocaleString("en-US", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
  }
  return /0/.test(numFmt) ? value.toFixed(decimals) : String(value);
}

function rowsModel(name: string, rows: string[][]): SheetModel {
  const columnCount = Math.max(0, ...rows.map((row) => row.length));
  const cells = rows.length * columnCount;
  if (cells > MAX_SHEET_CELLS) return { name, status: "too-large", cells };
  return {
    name,
    status: "ready",
    rows: rows.map((row) => Array.from({ length: columnCount }, (_, index) => row[index] ?? "")),
    columnWidths: Array.from({ length: columnCount }, () => DEFAULT_COLUMN_PX),
    merges: [],
  };
}

/** RFC 4180 CSV: quoted fields may hold commas, quotes doubled, and line breaks. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += char;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function decodeRange(ref: string): SheetMerge | null {
  const match = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(ref);
  if (!match) return null;
  const [, startColumn, startRow, endColumn, endRow] = match;
  const column = columnIndex(startColumn!);
  const row = Number(startRow) - 1;
  return {
    row,
    column,
    rows: Number(endRow) - row,
    columns: columnIndex(endColumn!) - column + 1,
  };
}

function columnIndex(name: string): number {
  let index = 0;
  for (const char of name) index = index * 26 + (char.charCodeAt(0) - 64);
  return index - 1;
}

function clampWidth(px: number) {
  return Math.min(MAX_COLUMN_PX, Math.max(MIN_COLUMN_PX, Math.round(px)));
}

/** The spreadsheet column name for a zero-based index: A, B, … Z, AA, AB, … */
export function columnName(index: number): string {
  let name = "";
  for (let rest = index + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) {
    name = String.fromCharCode(65 + ((rest - 1) % 26)) + name;
  }
  return name;
}

/** The sheet as CSV, quoting only what needs it. */
export function sheetCsv(rows: readonly (readonly string[])[]): string {
  return rows
    .map((row) =>
      row
        .map((value) => (/[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value))
        .join(","),
    )
    .join("\n");
}

function isCsv(mimeType: string) {
  return mimeType.split(";")[0]?.trim().toLowerCase() === "text/csv";
}
