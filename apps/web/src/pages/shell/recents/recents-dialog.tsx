import { Trans, useLingui } from "@lingui/react/macro";
import { useNow } from "@rakazo/chat-ui/hooks";
import type { IsoDay } from "@rakazo/core";
import {
  addDays,
  addMonths,
  dayDate,
  firstDayOfWeek,
  isoDay,
  startOfWeek,
  weekDays,
} from "@rakazo/core";
import {
  BotAvatar,
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  GroupAvatar,
  SectionHeading,
  ToggleGroup,
  ToggleGroupItem,
} from "@rakazo/ui-web";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RecentsView } from "../../../lib/preferences/recents-view";
import { isRecentsView } from "../../../lib/preferences/recents-view";
import { formatRosterTime } from "../sidebar/sidebar-roster";
import { MonthCalendar, useDayFormats, WeekStrip, YearCalendar } from "./recents-calendar";
import type { ChatDay, RecentsChat } from "./recents-data";
import { chatKey, chatsOn, chatsPerDay } from "./recents-data";

/**
 * Chats by date: a recency list, and a week, month and year of days shaded by how many chats
 * were used. Picking a day lists its chats; picking a chat opens it.
 */
export function RecentsDialog({
  chats,
  activity,
  view,
  onViewChange,
  onOpenChat,
  onClose,
  now,
  spaceNames,
}: {
  chats: readonly RecentsChat[];
  activity: readonly ChatDay[];
  view: RecentsView;
  onViewChange: (view: RecentsView) => void;
  onOpenChat: (chat: RecentsChat) => void;
  onClose: () => void;
  /** The current time; the device clock by default. */
  now?: Date;
  /** Space names by id; each chat shows its space only when there is more than one. */
  spaceNames?: ReadonlyMap<string, string>;
}) {
  const { t, i18n } = useLingui();
  const locale = i18n.locale || "en";
  const formats = useDayFormats(locale);
  const weekStartsOn = firstDayOfWeek(locale);
  const clock = useNow(now ? null : 60_000);
  const nowAt = now ?? new Date(clock);
  const spaceOf = (chat: RecentsChat) =>
    spaceNames && spaceNames.size > 1 ? spaceNames.get(chat.chat.spaceId) : undefined;
  const today = isoDay(nowAt);
  const listTime = (updatedAt: string) => {
    const at = new Date(updatedAt);
    return at.getFullYear() === nowAt.getFullYear() || isoDay(at) > addDays(today, -7)
      ? formatRosterTime(updatedAt, nowAt)
      : formats.dayRange.format(dayDate(isoDay(at)));
  };
  const [anchor, setAnchor] = useState<IsoDay>(today);
  const [selected, setSelected] = useState<IsoDay | null>(today);
  const focusOpenedMonth = useRef(false);
  useEffect(() => {
    if (view !== "month" || !focusOpenedMonth.current) return;
    focusOpenedMonth.current = false;
    document.querySelector<HTMLElement>('[data-recents-body] [data-day][tabindex="0"]')?.focus();
  }, [view]);
  const [seenToday, setSeenToday] = useState(today);
  if (seenToday !== today) {
    setSeenToday(today);
    if (selected === seenToday) {
      setSelected(today);
      setAnchor(today);
    }
  }
  // Following midnight advances selection to today; keep focus on the active day cell.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (active !== document.body && !active?.matches("[data-recents-body] [data-day]")) return;
    document.querySelector<HTMLElement>('[data-recents-body] [data-day][tabindex="0"]')?.focus();
  }, [today]);
  const counts = useMemo(() => chatsPerDay(activity), [activity]);
  const byKey = useMemo(
    () => new Map(chats.map((chat) => [chatKey(chat.kind, chat.chat.id), chat])),
    [chats],
  );

  const periodStart = (target: Exclude<RecentsView, "list">, day: IsoDay): IsoDay =>
    target === "week"
      ? startOfWeek(day, weekStartsOn)
      : target === "month"
        ? addMonths(day, 0)
        : `${day.slice(0, 4)}-01-01`;

  const period =
    view === "week"
      ? {
          title: formats.dayRange.formatRange(
            dayDate(startOfWeek(anchor, weekStartsOn)),
            dayDate(addDays(startOfWeek(anchor, weekStartsOn), 6)),
          ),
          previous: t`Previous week`,
          next: t`Next week`,
          shift: (by: number) => addDays(anchor, by * 7),
          starts: (day: IsoDay) => periodStart("week", day),
        }
      : view === "month"
        ? {
            title: formats.monthYear.format(dayDate(anchor)),
            previous: t`Previous month`,
            next: t`Next month`,
            shift: (by: number) => addMonths(anchor, by),
            starts: (day: IsoDay) => periodStart("month", day),
          }
        : view === "year"
          ? {
              title: formats.year.format(dayDate(anchor)),
              previous: t`Previous year`,
              next: t`Next year`,
              shift: (by: number) => addMonths(anchor, by * 12),
              starts: (day: IsoDay) => periodStart("year", day),
            }
          : null;

  function move(by: number) {
    if (!period) return;
    const next = period.shift(by);
    setAnchor(next);
    // Back on the current period, today is picked again; elsewhere nothing is.
    setSelected(period.starts(next) === period.starts(today) ? today : null);
  }

  function selectDay(day: IsoDay) {
    if (view === "week" && day === selected) {
      setSelected(null);
      return;
    }
    setSelected(day);
    if (view === "month" && day.slice(0, 7) !== anchor.slice(0, 7)) setAnchor(day);
    if (view === "week" && startOfWeek(day, weekStartsOn) !== startOfWeek(anchor, weekStartsOn))
      setAnchor(day);
  }

  const weekResults = selected
    ? [selected]
    : weekDays(anchor, weekStartsOn)
        .filter((day) => day <= today && counts.has(day))
        .reverse();

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent
        data-testid="recents"
        data-recents-view={view}
        className="flex h-[min(720px,calc(100%-2rem))] max-h-[calc(100%-2rem)] w-[min(480px,calc(100%-2rem))] flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-[480px]"
      >
        <div className="flex shrink-0 flex-col gap-4 px-5 pt-5 pb-4">
          <DialogTitle className="text-body-lg">
            <Trans>Recents</Trans>
          </DialogTitle>
          <ToggleGroup
            aria-label={t`View`}
            variant="segmented"
            size="sm"
            spacing={1}
            className="grid w-full grid-cols-4"
            value={[view]}
            onValueChange={([next]) => {
              if (!isRecentsView(next ?? null) || next === view) return;
              onViewChange(next as RecentsView);
              if (next === "month" || next === "week") {
                const focus = selected ?? anchor;
                setAnchor(focus);
                setSelected(
                  selected ??
                    (periodStart(next, focus) === periodStart(next, today) ? today : null),
                );
              }
            }}
          >
            <ToggleGroupItem value="list">
              <Trans>List</Trans>
            </ToggleGroupItem>
            <ToggleGroupItem value="week">
              <Trans>Week</Trans>
            </ToggleGroupItem>
            <ToggleGroupItem value="month">
              <Trans>Month</Trans>
            </ToggleGroupItem>
            <ToggleGroupItem value="year">
              <Trans>Year</Trans>
            </ToggleGroupItem>
          </ToggleGroup>
          {period ? (
            <div className="flex items-center justify-between">
              <Button
                variant="ghost"
                size="icon"
                aria-label={period.previous}
                onClick={() => move(-1)}
              >
                <ChevronLeft className="rtl:rotate-180" aria-hidden="true" />
              </Button>
              <SectionHeading data-testid="recents-period" aria-live="polite">
                {period.title}
              </SectionHeading>
              <Button
                variant="ghost"
                size="icon"
                aria-label={period.next}
                className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
                disabled={period.starts(period.shift(1)) > today}
                focusableWhenDisabled
                onClick={() => move(1)}
              >
                <ChevronRight className="rtl:rotate-180" aria-hidden="true" />
              </Button>
            </div>
          ) : null}
        </div>
        <div
          key={view}
          data-recents-body
          className="rk-scroll scroll-fade-y scroll-fade-12 min-h-0 flex-1 overflow-y-auto px-5 pb-5"
        >
          {view === "list" && chats.length === 0 ? (
            <p className="py-2 text-body-sm text-faint-foreground">
              <Trans>No chats</Trans>
            </p>
          ) : view === "list" ? (
            <ul className="-mx-2.5 flex flex-col">
              {chats.map((chat) => (
                <li key={chatKey(chat.kind, chat.chat.id)}>
                  <ChatRow
                    chat={chat}
                    time={listTime(chat.chat.updatedAt)}
                    space={spaceOf(chat)}
                    onOpen={onOpenChat}
                  />
                </li>
              ))}
            </ul>
          ) : view === "week" ? (
            <div className="flex flex-col gap-5">
              <WeekStrip
                anchor={anchor}
                weekStartsOn={weekStartsOn}
                counts={counts}
                selected={selected}
                today={today}
                formats={formats}
                onSelect={selectDay}
              />
              <div className="flex flex-col gap-5">
                {weekResults.length === 0 ? (
                  <p className="py-2 text-body-sm text-faint-foreground">
                    <Trans>No chats</Trans>
                  </p>
                ) : (
                  weekResults.map((day) => (
                    <DayChats
                      key={day}
                      day={day}
                      entries={chatsOn(activity, day)}
                      byKey={byKey}
                      formats={formats}
                      spaceOf={spaceOf}
                      onOpen={onOpenChat}
                    />
                  ))
                )}
              </div>
            </div>
          ) : view === "month" ? (
            <div className="flex flex-col gap-5">
              <MonthCalendar
                anchor={anchor}
                weekStartsOn={weekStartsOn}
                counts={counts}
                selected={selected}
                today={today}
                formats={formats}
                onSelect={selectDay}
              />
              {selected ? (
                <DayChats
                  day={selected}
                  entries={chatsOn(activity, selected)}
                  byKey={byKey}
                  formats={formats}
                  spaceOf={spaceOf}
                  onOpen={onOpenChat}
                />
              ) : null}
            </div>
          ) : (
            <YearCalendar
              year={Number(anchor.slice(0, 4))}
              weekStartsOn={weekStartsOn}
              counts={counts}
              today={today}
              formats={formats}
              onOpenMonth={(month) => {
                setAnchor(month);
                setSelected(month.slice(0, 7) === today.slice(0, 7) ? today : null);
                focusOpenedMonth.current = true;
                onViewChange("month");
              }}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

type Formats = ReturnType<typeof useDayFormats>;

/** A day's heading with its chat count, then its chats latest first. */
function DayChats({
  day,
  entries,
  byKey,
  formats,
  spaceOf,
  onOpen,
}: {
  day: IsoDay;
  entries: ChatDay[];
  byKey: ReadonlyMap<string, RecentsChat>;
  formats: Formats;
  spaceOf: (chat: RecentsChat) => string | undefined;
  onOpen: (chat: RecentsChat) => void;
}) {
  const rows = entries.flatMap((entry) => {
    const chat = byKey.get(chatKey(entry.kind, entry.id));
    return chat ? [{ entry, chat }] : [];
  });
  return (
    <section data-testid="recents-day" data-day={day}>
      <SectionHeading
        as="h4"
        variant="label"
        className="flex items-baseline justify-between pb-1 font-normal"
      >
        <span>{formats.long.format(dayDate(day))}</span>
        {rows.length > 0 ? <span className="tabular-nums">{rows.length}</span> : null}
      </SectionHeading>
      {rows.length === 0 ? (
        <p className="py-2 text-body-sm text-faint-foreground">
          <Trans>No chats</Trans>
        </p>
      ) : (
        <ul className="-mx-2.5 flex flex-col">
          {rows.map(({ entry, chat }) => (
            <li key={entry.id}>
              <ChatRow
                chat={chat}
                time={formats.time.format(new Date(entry.lastAt))}
                space={spaceOf(chat)}
                onOpen={onOpen}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function ChatRow({
  chat,
  time,
  space,
  onOpen,
}: {
  chat: RecentsChat;
  time: string;
  space?: string;
  onOpen: (chat: RecentsChat) => void;
}) {
  return (
    <button
      type="button"
      data-testid="recents-chat"
      onClick={() => onOpen(chat)}
      className="flex w-full min-w-0 items-center gap-3 rounded-xl px-2.5 py-2 text-start outline-none transition-colors duration-150 hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50 motion-reduce:transition-none"
    >
      {chat.kind === "bot" ? (
        <BotAvatar
          avatarSet={chat.chat.avatarSet}
          color={chat.chat.color}
          identity={chat.chat.id}
          size={24}
        />
      ) : (
        <GroupAvatar members={chat.chat.members} size={24} />
      )}
      <span className="min-w-0 flex-1 truncate text-body">{chat.chat.name}</span>
      {space ? (
        <span className="max-w-[40%] shrink-0 truncate text-caption text-muted-foreground">
          {space}
        </span>
      ) : null}
      <span className="shrink-0 text-caption tabular-nums text-muted-foreground">{time}</span>
    </button>
  );
}
