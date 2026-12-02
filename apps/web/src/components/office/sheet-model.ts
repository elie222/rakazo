import type { CellObject, Range, WorkSheet } from "xlsx";

/** Past this a sheet is refused rather than parsed; it still downloads. */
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
  const XLSX = await import("xlsx");
  // A CSV is text: decoding it here keeps Vietnamese and other UTF-8 text intact.
  const workbook = isCsv(mimeType)
    ? XLSX.read(new TextDecoder("utf-8").decode(bytes), { type: "string", dense: true })
    : XLSX.read(bytes, { type: "array", dense: true });
  return workbook.SheetNames.map((name) => {
    const sheet = workbook.Sheets[name];
    return sheet
      ? sheetModel(name, sheet, (ref) => XLSX.utils.decode_range(ref))
      : { name, status: "ready", rows: [], columnWidths: [], merges: [] };
  });
}

export function sheetModel(
  name: string,
  sheet: WorkSheet,
  decodeRange: (ref: string) => Range,
): SheetModel {
  const ref = sheet["!ref"];
  if (!ref) return { name, status: "ready", rows: [], columnWidths: [], merges: [] };
  const range = decodeRange(ref);
  const rowCount = range.e.r - range.s.r + 1;
  const columnCount = range.e.c - range.s.c + 1;
  const cells = rowCount * columnCount;
  if (cells > MAX_SHEET_CELLS) return { name, status: "too-large", cells };

  const dense = (sheet as { "!data"?: (CellObject | undefined)[][] })["!data"] ?? [];
  const rows: string[][] = [];
  for (let row = range.s.r; row <= range.e.r; row += 1) {
    const source = dense[row] ?? [];
    const values: string[] = [];
    for (let column = range.s.c; column <= range.e.c; column += 1) {
      values.push(cellText(source[column]));
    }
    rows.push(values);
  }

  const columnWidths = Array.from({ length: columnCount }, (_, index) => {
    const info = sheet["!cols"]?.[range.s.c + index];
    const px = info?.wpx ?? (info?.wch ? info.wch * 7 + 12 : DEFAULT_COLUMN_PX);
    return Math.min(MAX_COLUMN_PX, Math.max(MIN_COLUMN_PX, Math.round(px)));
  });

  const merges = (sheet["!merges"] ?? []).map((merge) => ({
    row: merge.s.r - range.s.r,
    column: merge.s.c - range.s.c,
    rows: merge.e.r - merge.s.r + 1,
    columns: merge.e.c - merge.s.c + 1,
  }));

  return { name, status: "ready", rows, columnWidths, merges };
}

/** What Excel shows in a cell: its formatted text, else its value, else its formula. */
export function cellText(cell: CellObject | undefined): string {
  if (!cell) return "";
  if (cell.w !== undefined) return cell.w;
  if (cell.v !== undefined && cell.v !== null) return String(cell.v);
  if (cell.f) return `=${cell.f}`;
  return "";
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
