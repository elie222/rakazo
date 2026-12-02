import { useLingui } from "@lingui/react/macro";
import { Empty, EmptyDescription } from "@rakazo/ui-web";
import { useEffect, useMemo, useRef, useState } from "react";
import type { SheetMerge } from "./sheet-model";
import { columnName } from "./sheet-model";

const ROW_HEIGHT = 28;
const ROW_HEADER_WIDTH = 56;
/** Rows drawn above and below the visible window, so a fast scroll does not show blanks. */
const OVERSCAN = 12;

/** A merge's first drawn cell, spanning what shows of it, or a cell a merge covers. */
type CellLayout = { row: number; rows: number; columns: number } | "covered";

/**
 * A spreadsheet as a table that keeps only the visible rows in the page, so a sheet of tens of
 * thousands of rows scrolls as smoothly as a short one. Spacer rows above and below hold the
 * scroll height of the rows left out.
 */
export function SheetGrid({
  rows,
  columnWidths,
  merges,
  label,
}: {
  rows: readonly (readonly string[])[];
  columnWidths: readonly number[];
  merges: readonly SheetMerge[];
  label: string;
}) {
  const { t } = useLingui();
  const viewport = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(0);
  const empty = rows.length === 0;

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    setHeight(element.clientHeight);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setHeight(element.clientHeight));
    observer.observe(element);
    return () => observer.disconnect();
  }, [empty]);

  const totalWidth = ROW_HEADER_WIDTH + columnWidths.reduce((sum, width) => sum + width, 0);
  const first = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(rows.length, Math.ceil((scrollTop + height) / ROW_HEIGHT) + OVERSCAN);
  const layout = useMemo(() => cellLayout(merges, first, last), [merges, first, last]);

  if (empty) {
    return (
      <Empty>
        <EmptyDescription>{t`This sheet is empty.`}</EmptyDescription>
      </Empty>
    );
  }

  return (
    <div
      ref={viewport}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: A scrolling table must take focus so the keyboard can scroll it.
      tabIndex={0}
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      className="h-full overflow-auto bg-background text-body-sm focus-visible:outline-none"
    >
      <table
        aria-label={label}
        aria-rowcount={rows.length + 1}
        className="table-fixed border-separate border-spacing-0"
        style={{ width: totalWidth }}
      >
        <colgroup>
          <col style={{ width: ROW_HEADER_WIDTH }} />
          {columnWidths.map((width, column) => (
            <col key={column} style={{ width }} />
          ))}
        </colgroup>
        <thead>
          <tr style={{ height: ROW_HEIGHT }}>
            <td className="sticky start-0 top-0 z-30 border-e border-b border-border bg-muted" />
            {columnWidths.map((_, column) => (
              <th
                key={column}
                scope="col"
                className="sticky top-0 z-20 truncate border-e border-b border-border bg-muted px-2 font-normal text-muted-foreground"
              >
                {columnName(column)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {first > 0 ? <tr aria-hidden style={{ height: first * ROW_HEIGHT }} /> : null}
          {rows.slice(first, last).map((values, offset) => {
            const row = first + offset;
            return (
              <tr key={row} aria-rowindex={row + 2} style={{ height: ROW_HEIGHT }}>
                <th
                  scope="row"
                  className="sticky start-0 z-10 border-e border-b border-border bg-muted px-2 text-end font-normal text-muted-foreground tabular-nums"
                >
                  {row + 1}
                </th>
                {columnWidths.map((_, column) => {
                  const cell = layout.get(`${row}:${column}`);
                  if (cell === "covered") return null;
                  const value = (cell ? rows[cell.row]?.[column] : values[column]) ?? "";
                  return (
                    <td
                      key={column}
                      colSpan={cell?.columns}
                      rowSpan={cell?.rows}
                      title={value.length > 24 ? value : undefined}
                      className={`truncate border-e border-b border-border px-2 text-foreground ${isNumeric(value) ? "text-end tabular-nums" : ""}`}
                    >
                      {value}
                    </td>
                  );
                })}
              </tr>
            );
          })}
          {last < rows.length ? (
            <tr aria-hidden style={{ height: (rows.length - last) * ROW_HEIGHT }} />
          ) : null}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Each merge drawn as one cell over its rows in the drawn window, from `first` up to `last`.
 * A window that starts inside a merge draws the merge on the window's first row.
 */
function cellLayout(
  merges: readonly SheetMerge[],
  first: number,
  last: number,
): Map<string, CellLayout> {
  const layout = new Map<string, CellLayout>();
  for (const merge of merges) {
    const top = Math.max(merge.row, first);
    const bottom = Math.min(merge.row + merge.rows, last);
    if (top >= bottom) continue;
    for (let row = top; row < bottom; row += 1) {
      for (let column = merge.column; column < merge.column + merge.columns; column += 1) {
        layout.set(`${row}:${column}`, "covered");
      }
    }
    layout.set(`${top}:${merge.column}`, {
      row: merge.row,
      rows: bottom - top,
      columns: merge.columns,
    });
  }
  return layout;
}

function isNumeric(value: string) {
  return /^[-+(]?[\d.,\s]+%?\)?$/.test(value) && /\d/.test(value);
}
