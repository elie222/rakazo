import { useLingui } from "@lingui/react/macro";
import { Empty, EmptyDescription } from "@rakazo/ui-web";
import { useMemo, useRef, useState } from "react";
import { useEventListener } from "../../lib/use-event-listener";
import type { SheetMerge } from "./sheet-model";
import { columnName } from "./sheet-model";

const ROW_HEIGHT = 28;
const ROW_HEADER_WIDTH = 56;
/** Rows drawn above and below the visible window, so a fast scroll does not show blanks. */
const OVERSCAN = 12;

type CellLayout = { span: number } | "covered";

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
  const [height, setHeight] = useState(800);
  useEventListener(window, "resize", () => setHeight(viewport.current?.clientHeight ?? 800));

  const layout = useMemo(() => cellLayout(merges), [merges]);
  const totalWidth = ROW_HEADER_WIDTH + columnWidths.reduce((sum, width) => sum + width, 0);
  const first = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(rows.length, Math.ceil((scrollTop + height) / ROW_HEIGHT) + OVERSCAN);

  if (rows.length === 0) {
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
      onScroll={(event) => {
        setScrollTop(event.currentTarget.scrollTop);
        setHeight(event.currentTarget.clientHeight);
      }}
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
                  const value = values[column] ?? "";
                  return (
                    <td
                      key={column}
                      colSpan={cell?.span}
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

/** Merged cells across one row span its width; cells under a taller merge stay blank. */
function cellLayout(merges: readonly SheetMerge[]): Map<string, CellLayout> {
  const layout = new Map<string, CellLayout>();
  for (const merge of merges) {
    for (let row = merge.row; row < merge.row + merge.rows; row += 1) {
      layout.set(`${row}:${merge.column}`, { span: merge.columns });
      for (let column = merge.column + 1; column < merge.column + merge.columns; column += 1) {
        layout.set(`${row}:${column}`, "covered");
      }
    }
  }
  return layout;
}

function isNumeric(value: string) {
  return /^[-+(]?[\d.,\s]+%?\)?$/.test(value) && /\d/.test(value);
}
