import { isCsvMimeType } from "@rakazo/contracts";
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
      /** Cells, as `row:column`, that show a formula itself rather than text or its result. */
      formulas: ReadonlySet<string>;
    }
  | { name: string; status: "too-large"; cells: number };

/** Every sheet in a workbook, as text the grid can lay out. */
export async function readWorkbook(bytes: Uint8Array, mimeType: string): Promise<SheetModel[]> {
  if (isCsvMimeType(mimeType)) {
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
  const formulas = new Set<string>();
  for (let row = 1; row <= rowCount; row += 1) {
    const source = sheet.getRow(row);
    const values: string[] = [];
    for (let column = 1; column <= columnCount; column += 1) {
      const cell = source.getCell(column);
      // Cells under a merge repeat its value; only the merge's first cell shows it.
      const covered = cell.isMerged && cell.master !== cell;
      values.push(covered ? "" : cellText(cell.value, cell.numFmt));
      if (!covered && showsFormula(cell.value)) formulas.add(`${row - 1}:${column - 1}`);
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

  return { name: sheet.name, status: "ready", rows, columnWidths, merges, formulas };
}

function showsFormula(value: CellValue): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !(value instanceof Date) &&
    ("formula" in value || "sharedFormula" in value) &&
    value.result === undefined
  );
}

/** What Excel shows in a cell: its value in the cell's number format, or a formula's result. */
export function cellText(value: CellValue, numFmt?: string): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return formatDate(value, numFmt);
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

/**
 * The common Excel number formats: grouping, percentages, and decimals, where each `0` after the
 * point is always shown and each `#` only when the value has that digit.
 */
function formatNumber(value: number, numFmt = "General"): string {
  const section = numFmt.split(";")[0] ?? "";
  if (section === "General" || !/[0#]/.test(section)) return String(value);
  const fraction = /\.([0#]+)/.exec(section)?.[1] ?? "";
  const percent = section.includes("%");
  const text = (percent ? value * 100 : value).toLocaleString("en-US", {
    minimumFractionDigits: fraction.replaceAll("#", "").length,
    maximumFractionDigits: fraction.length,
    useGrouping: /[0#],[0#]/.test(section),
  });
  return percent ? `${text}%` : text;
}

const DATE_TOKEN =
  /"[^"]*"|\\.|\[[^\]]*\]|yyyy|yy|mmmm|mmm|mm|m|dddd|ddd|dd|d|hh|h|ss|s|AM\/PM|./gi;

/**
 * A date in its cell's format (years, months, days, hours, minutes, seconds, AM/PM), read in UTC
 * as the workbook stores it. Without a date format it reads as an ISO date, with its time when
 * it has one.
 */
function formatDate(date: Date, numFmt = "General"): string {
  const section = numFmt.split(";")[0] ?? "";
  if (!/[ymdhs]/i.test(section.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, ""))) {
    const iso = date.toISOString();
    return iso.endsWith("T00:00:00.000Z")
      ? iso.slice(0, 10)
      : `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
  }
  const tokens = section.match(DATE_TOKEN) ?? [];
  const twelveHour = tokens.some((token) => /^AM\/PM$/i.test(token));
  const pad = (number: number, width = 2) => String(number).padStart(width, "0");
  const hours = date.getUTCHours();
  const shownHours = twelveHour ? hours % 12 || 12 : hours;
  const name = (options: Intl.DateTimeFormatOptions) =>
    date.toLocaleString("en-US", { ...options, timeZone: "UTC" });
  return tokens
    .map((token, index) => {
      const lower = token.toLowerCase();
      // `m` means minutes right after an hour or right before a second, months elsewhere.
      if (lower === "m" || lower === "mm") {
        const before = tokens.slice(0, index).findLast((other) => /^[a-z]/i.test(other));
        const after = tokens.slice(index + 1).find((other) => /^[a-z]/i.test(other));
        if (/^h/i.test(before ?? "") || /^s/i.test(after ?? "")) {
          return lower === "mm" ? pad(date.getUTCMinutes()) : String(date.getUTCMinutes());
        }
        return lower === "mm" ? pad(date.getUTCMonth() + 1) : String(date.getUTCMonth() + 1);
      }
      if (lower === "yyyy") return String(date.getUTCFullYear());
      if (lower === "yy") return pad(date.getUTCFullYear() % 100);
      if (lower === "mmmm") return name({ month: "long" });
      if (lower === "mmm") return name({ month: "short" });
      if (lower === "dddd") return name({ weekday: "long" });
      if (lower === "ddd") return name({ weekday: "short" });
      if (lower === "dd") return pad(date.getUTCDate());
      if (lower === "d") return String(date.getUTCDate());
      if (lower === "hh") return pad(shownHours);
      if (lower === "h") return String(shownHours);
      if (lower === "ss") return pad(date.getUTCSeconds());
      if (lower === "s") return String(date.getUTCSeconds());
      if (lower === "am/pm") return hours < 12 ? "AM" : "PM";
      if (token.startsWith('"')) return token.slice(1, -1);
      if (token.startsWith("\\")) return token.slice(1);
      if (token.startsWith("[")) return "";
      return token;
    })
    .join("");
}

function rowsModel(name: string, rows: string[][]): SheetModel {
  // A loop, since spreading one argument per row overflows the call stack on a tall CSV.
  let columnCount = 0;
  for (const row of rows) columnCount = Math.max(columnCount, row.length);
  const cells = rows.length * columnCount;
  if (cells > MAX_SHEET_CELLS) return { name, status: "too-large", cells };
  return {
    name,
    status: "ready",
    rows: rows.map((row) => Array.from({ length: columnCount }, (_, index) => row[index] ?? "")),
    columnWidths: Array.from({ length: columnCount }, () => DEFAULT_COLUMN_PX),
    merges: [],
    formulas: new Set(),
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

/**
 * The sheet as CSV, quoting only what needs it. Text that a spreadsheet would read as a formula
 * (starting with =, +, -, @, a tab or a carriage return) is marked as text with a leading `'`, so
 * pasting a copied file elsewhere cannot run it; only the sheet's real formulas stay formulas.
 */
export function sheetCsv(
  rows: readonly (readonly string[])[],
  formulas: ReadonlySet<string> = new Set(),
): string {
  return rows
    .map((row, rowIndex) =>
      row
        .map((value, column) => {
          const text =
            /^[=+\-@\t\r]/.test(value) &&
            !formulas.has(`${rowIndex}:${column}`) &&
            !PLAIN_NUMBER.test(value)
              ? `'${value}`
              : value;
          return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
        })
        .join(","),
    )
    .join("\n");
}

const PLAIN_NUMBER = /^[-+]?[\d,]*\.?\d+%?$/;
