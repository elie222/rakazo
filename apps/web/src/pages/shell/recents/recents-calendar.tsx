import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { IsoDay, MonthCell } from "@rakazo/core";
import { activityStep, addDays, dayDate, monthGrid, weekDays } from "@rakazo/core";
import { cn, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@rakazo/ui-web";
import type { KeyboardEvent } from "react";
import { memo, useMemo } from "react";

// Ink at rising strength, so the grid stays monochrome and flips with the theme.
const MONTH_SHADE = [
  "",
  "bg-foreground/6",
  "bg-foreground/11",
  "bg-foreground/18",
  "bg-foreground/28",
];
const YEAR_SHADE = [
  "bg-foreground/6",
  "bg-foreground/16",
  "bg-foreground/28",
  "bg-foreground/44",
  "bg-foreground/70",
];

/** Every format but `time` labels a calendar day, so it takes `dayDate(day)` and reads it in UTC. */
export function useDayFormats(locale: string) {
  return useMemo(
    () => ({
      long: new Intl.DateTimeFormat(locale, {
        weekday: "long",
        day: "numeric",
        month: "long",
        timeZone: "UTC",
      }),
      monthYear: new Intl.DateTimeFormat(locale, {
        month: "long",
        year: "numeric",
        timeZone: "UTC",
      }),
      shortMonth: new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" }),
      year: new Intl.DateTimeFormat(locale, { year: "numeric", timeZone: "UTC" }),
      dayRange: new Intl.DateTimeFormat(locale, {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      }),
      weekday: new Intl.DateTimeFormat(locale, { weekday: "narrow", timeZone: "UTC" }),
      weekdayName: new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }),
      date: new Intl.DateTimeFormat(locale, { day: "numeric", timeZone: "UTC" }),
      time: new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }),
    }),
    [locale],
  );
}

type Formats = ReturnType<typeof useDayFormats>;

function useCellLabel(formats: Formats) {
  const { t } = useLingui();
  return (day: IsoDay, count: number) => {
    const date = formats.long.format(dayDate(day));
    return count > 0
      ? t`${date}, ${plural(count, { one: "# chat", other: "# chats" })}`
      : t`${date}, no chats`;
  };
}

/** One day: its number on an ink shade for how many chats it had. */
function DayCell({
  day,
  count,
  max,
  selected,
  today,
  future,
  focusable,
  label,
  formats,
  onSelect,
}: {
  day: IsoDay;
  count: number;
  max: number;
  selected: boolean;
  today: boolean;
  future: boolean;
  focusable: boolean;
  label: string;
  formats: Formats;
  onSelect: (day: IsoDay) => void;
}) {
  return (
    <button
      type="button"
      data-day={day}
      data-recents-count={count}
      aria-pressed={selected}
      aria-current={today ? "date" : undefined}
      aria-label={label}
      tabIndex={focusable ? 0 : -1}
      disabled={future}
      onClick={() => onSelect(day)}
      className={cn(
        "flex h-10 w-full items-center justify-center rounded-lg text-body-sm tabular-nums outline-none transition-colors duration-150 focus-visible:ring-3 focus-visible:ring-ring/50 disabled:text-faint-foreground motion-reduce:transition-none",
        selected
          ? "bg-primary text-primary-foreground"
          : cn(MONTH_SHADE[activityStep(count, max)], "hover:bg-accent"),
        today && !selected && "font-semibold underline decoration-1 underline-offset-4",
      )}
    >
      {formats.date.format(dayDate(day))}
    </button>
  );
}

/**
 * Weeks of days as a table: a weekday heading per column, then a row per week. Arrow keys move
 * the selection by a day or a week.
 */
function DayTable({
  label,
  weeks,
  counts,
  selected,
  today,
  formats,
  canSelect,
  onSelect,
}: {
  label: string;
  weeks: MonthCell[][];
  counts: ReadonlyMap<IsoDay, number>;
  selected: IsoDay | null;
  today: IsoDay;
  formats: Formats;
  canSelect: (day: IsoDay) => boolean;
  onSelect: (day: IsoDay) => void;
}) {
  const cellLabel = useCellLabel(formats);
  const inView = weeks.flat().filter((cell) => cell.inMonth);
  const max = Math.max(0, ...inView.map((cell) => counts.get(cell.day) ?? 0));
  const focusDay =
    selected && inView.some((cell) => cell.day === selected)
      ? selected
      : inView.some((cell) => cell.day === today)
        ? today
        : inView[0]?.day;

  function onKeyDown(event: KeyboardEvent<HTMLTableElement>) {
    // Leave modified arrows (back and forward) to the shell.
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const table = event.currentTarget;
    const rtl = getComputedStyle(table).direction === "rtl";
    const by = {
      ArrowLeft: rtl ? 1 : -1,
      ArrowRight: rtl ? -1 : 1,
      ArrowUp: -7,
      ArrowDown: 7,
    }[event.key];
    const focused = (event.target as HTMLElement).closest<HTMLElement>("[data-day]")?.dataset.day;
    const from = focused ?? selected ?? focusDay;
    if (by === undefined || !from) return;
    const next = addDays(from, by);
    if (!canSelect(next)) return;
    event.preventDefault();
    onSelect(next);
    // Moving past the month's edge shows the next month first, so focus once it has drawn.
    requestAnimationFrame(() => {
      table
        .closest("[data-recents-body]")
        ?.querySelector<HTMLElement>(`[data-day="${next}"]`)
        ?.focus();
    });
  }

  return (
    <div className="-mx-1">
      <Table
        aria-label={label}
        onKeyDown={onKeyDown}
        className="table-fixed border-separate border-spacing-1"
      >
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            {(weeks[0] ?? []).map((cell) => (
              <TableHead
                key={cell.day}
                scope="col"
                abbr={formats.weekdayName.format(dayDate(cell.day))}
                className="h-auto px-0 pb-0.5 text-center text-caption font-normal text-faint-foreground"
              >
                {formats.weekday.format(dayDate(cell.day))}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {weeks.map((week) => (
            <TableRow key={week[0]?.day} className="hover:bg-transparent">
              {week.map((cell) => (
                <TableCell key={cell.day} className="p-0">
                  {cell.inMonth ? (
                    <DayCell
                      day={cell.day}
                      count={counts.get(cell.day) ?? 0}
                      max={max}
                      selected={cell.day === selected}
                      today={cell.day === today}
                      future={cell.day > today}
                      focusable={cell.day === focusDay}
                      label={cellLabel(cell.day, counts.get(cell.day) ?? 0)}
                      formats={formats}
                      onSelect={onSelect}
                    />
                  ) : null}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

type CalendarProps = {
  anchor: IsoDay;
  weekStartsOn: number;
  counts: ReadonlyMap<IsoDay, number>;
  selected: IsoDay | null;
  today: IsoDay;
  formats: Formats;
  onSelect: (day: IsoDay) => void;
};

export function MonthCalendar({ anchor, weekStartsOn, today, formats, ...rest }: CalendarProps) {
  const weeks = useMemo(() => monthGrid(anchor, weekStartsOn), [anchor, weekStartsOn]);
  return (
    <DayTable
      label={formats.monthYear.format(dayDate(anchor))}
      weeks={weeks}
      today={today}
      formats={formats}
      canSelect={(day) => day <= today}
      {...rest}
    />
  );
}

export function WeekStrip({ anchor, weekStartsOn, today, formats, ...rest }: CalendarProps) {
  const days = weekDays(anchor, weekStartsOn);
  const first = days[0] ?? anchor;
  return (
    <DayTable
      label={formats.dayRange.formatRange(dayDate(first), dayDate(days[6] ?? anchor))}
      weeks={[days.map((day) => ({ day, inMonth: true }))]}
      today={today}
      formats={formats}
      canSelect={(day) => day <= today}
      {...rest}
    />
  );
}

/** One month as a small heatmap; the whole tile opens that month. */
const YearMonth = memo(function YearMonth({
  month,
  weekStartsOn,
  counts,
  max,
  today,
  formats,
  onOpen,
}: {
  month: IsoDay;
  weekStartsOn: number;
  counts: ReadonlyMap<IsoDay, number>;
  max: number;
  today: IsoDay;
  formats: Formats;
  onOpen: (month: IsoDay) => void;
}) {
  const { t } = useLingui();
  const weeks = monthGrid(month, weekStartsOn);
  const activeDays = weeks.flat().filter((cell) => cell.inMonth && counts.has(cell.day)).length;
  const name = formats.monthYear.format(dayDate(month));
  const future = month > today;
  return (
    <button
      type="button"
      data-month={month}
      disabled={future}
      aria-label={t`${name}, ${plural(activeDays, { one: "# day with chats", other: "# days with chats" })}`}
      onClick={() => onOpen(month)}
      className="flex flex-col gap-2 rounded-xl p-2 text-start outline-none transition-colors duration-150 hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none motion-reduce:transition-none"
    >
      <span className="flex items-baseline justify-between text-label">
        <span className={future ? "text-faint-foreground" : "font-medium text-foreground"}>
          {formats.shortMonth.format(dayDate(month))}
        </span>
        {activeDays > 0 ? (
          <span className="tabular-nums text-faint-foreground">{activeDays}</span>
        ) : null}
      </span>
      <span aria-hidden="true" className="grid grid-cols-7 gap-[3px]">
        {weeks.flat().map((cell) => (
          <span
            key={cell.day}
            className={cn(
              "aspect-square rounded-[3px]",
              !cell.inMonth
                ? "invisible"
                : cell.day > today
                  ? "bg-foreground/3"
                  : YEAR_SHADE[activityStep(counts.get(cell.day) ?? 0, max)],
            )}
          />
        ))}
      </span>
    </button>
  );
});

export function YearCalendar({
  year,
  weekStartsOn,
  counts,
  today,
  formats,
  onOpenMonth,
}: {
  year: number;
  weekStartsOn: number;
  counts: ReadonlyMap<IsoDay, number>;
  today: IsoDay;
  formats: Formats;
  onOpenMonth: (month: IsoDay) => void;
}) {
  const months = Array.from(
    { length: 12 },
    (_, index) => `${year}-${String(index + 1).padStart(2, "0")}-01`,
  );
  let max = 0;
  for (const [day, count] of counts) if (day.startsWith(`${year}-`)) max = Math.max(max, count);
  return (
    <div className="grid grid-cols-3 gap-x-2 gap-y-1">
      {months.map((month) => (
        <YearMonth
          key={month}
          month={month}
          weekStartsOn={weekStartsOn}
          counts={counts}
          max={max}
          today={today}
          formats={formats}
          onOpen={onOpenMonth}
        />
      ))}
    </div>
  );
}
