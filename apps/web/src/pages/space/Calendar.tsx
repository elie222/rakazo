import { Trans, useLingui } from "@lingui/react/macro";
import type { CalendarEntry, CalendarEntryStatus } from "@rakazo/contracts";
import {
  addDaysLocal,
  ClientError,
  entryDayKeys,
  entryLastDay,
  followStream,
  formatEntryDetails,
  formatEntryTime,
  localDateKey,
  monthGridDays,
  startOfDayLocal,
} from "@rakazo/core";
import {
  Badge,
  Button,
  buttonVariants,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  OptionSelect,
  SectionHeading,
  Spinner,
  Switch,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
  toast,
  WorkspaceAppIllustration,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, ExternalLink, Pencil, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { IconTooltip } from "../../components/IconTooltip";
import { Notice } from "../../components/Notice";
import { AskBotButton } from "../../components/spaces/AskBotButton";
import { WindowChrome } from "../../components/WindowChrome";
import { desktopBridge } from "../../lib/platform/desktop";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { spaceChanged } from "../../lib/query/space-changes";
import { errorText } from "../../lib/query/user-error";
import { useWorkspaceApps } from "../../lib/use-lab";
import { useAppRail } from "../shell/app-rail";

type CalendarMode = "month" | "agenda";

function toLocalDateTimeInput(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${localDateKey(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function toLocalDateInput(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return localDateKey(date);
}

function parseLocalInputToIso(value: string, allDay: boolean): string | null {
  if (!value) return null;
  const date = allDay ? new Date(`${value}T00:00:00`) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** The end field names the last day of an all-day entry; the saved end is the midnight after it. */
function parseEndInputToIso(value: string, allDay: boolean): string | null {
  const iso = parseLocalInputToIso(value, allDay);
  return iso && allDay ? addDaysLocal(new Date(iso), 1).toISOString() : iso;
}

function editValues(entry: CalendarEntry) {
  return {
    title: entry.title,
    allDay: entry.allDay,
    startsAt: entry.allDay
      ? toLocalDateInput(entry.startsAt)
      : toLocalDateTimeInput(entry.startsAt),
    endsAt: entry.endsAt
      ? entry.allDay
        ? localDateKey(entryLastDay(entry.startsAt, entry.endsAt))
        : toLocalDateTimeInput(entry.endsAt)
      : "",
    status: entry.status ?? "planned",
    notes: entry.notes ?? "",
  };
}

function entryPillClasses(entry: CalendarEntry): string {
  if (entry.status === "cancelled" || entry.status === "done") {
    return "border-s-2 border-muted-foreground/40 bg-muted/60 text-muted-foreground line-through hover:bg-muted";
  }
  switch (entry.source) {
    case "routine":
      return "border-s-2 border-violet-500 bg-violet-500/12 text-violet-700 hover:bg-violet-500/20 dark:text-violet-300";
    case "meeting":
    case "meeting_booking":
      return "border-s-2 border-emerald-500 bg-emerald-500/12 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300";
    default:
      return "border-s-2 border-blue-500 bg-blue-500/12 text-blue-700 hover:bg-blue-500/20 dark:text-blue-300";
  }
}

function entryDotClasses(entry: CalendarEntry): string {
  if (entry.status === "cancelled" || entry.status === "done") return "bg-muted-foreground/40";
  switch (entry.source) {
    case "routine":
      return "bg-violet-500";
    case "meeting":
    case "meeting_booking":
      return "bg-emerald-500";
    default:
      return "bg-blue-500";
  }
}

export function CalendarPage() {
  const { t, i18n } = useLingui();
  const rail = useAppRail();
  const collectionsEnabled = true;
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<CalendarMode>("month");
  const [anchor, setAnchor] = useState(() => startOfDayLocal(new Date()));
  const focusDay = useRef<string | null>(null);
  const [selectedEntry, setSelectedEntry] = useState<CalendarEntry | null>(null);
  const [creating, setCreating] = useState(false);

  const range = useMemo(() => {
    if (mode === "month") {
      const days = monthGridDays(anchor);
      const from = days[0]!;
      const to = addDaysLocal(days[days.length - 1]!, 1);
      return { from: from.toISOString(), to: to.toISOString(), days };
    }
    const from = startOfDayLocal(anchor);
    const to = addDaysLocal(from, 14);
    const days = Array.from({ length: 14 }, (_, i) => addDaysLocal(from, i));
    return { from: from.toISOString(), to: to.toISOString(), days };
  }, [anchor, mode]);

  const rangeQuery = useQuery({
    ...queries.calendar.range.queryOptions({
      input: { from: range.from, to: range.to },
    }),
    refetchOnWindowFocus: "always",
  });
  const botsQuery = useQuery(queries.bots.list.queryOptions());
  const bots = botsQuery.data ?? [];

  useEffect(
    () =>
      followStream(
        (signal) => queries.notifications.subscribe.call(undefined, { signal }),
        (frame) => {
          if (
            frame.type === "collections" ||
            frame.type === "routines" ||
            frame.type === "meetings" ||
            frame.type === "meetingCalendar"
          ) {
            void spaceChanged(frame.type, queryClient);
          }
        },
      ),
    [queryClient, queries],
  );

  const entries = rangeQuery.data ?? [];
  const entriesByDay = useMemo(() => {
    const map = new Map<string, CalendarEntry[]>();
    for (const entry of entries) {
      for (const key of entryDayKeys(entry.startsAt, entry.endsAt, range.days)) {
        const list = map.get(key) ?? [];
        list.push(entry);
        map.set(key, list);
      }
    }
    return map;
  }, [entries, range.days]);

  const todayKey = localDateKey(new Date());
  const headerRangeLabel =
    mode === "month"
      ? i18n.date(anchor, { month: "long", year: "numeric" })
      : `${i18n.date(anchor, { month: "short", day: "numeric" })} - ${i18n.date(addDaysLocal(anchor, 13), { month: "short", day: "numeric" })}`;

  function stepRange(delta: number) {
    if (mode === "month") {
      setAnchor(new Date(anchor.getFullYear(), anchor.getMonth() + delta, 1));
    } else {
      setAnchor(addDaysLocal(anchor, delta * 7));
    }
  }

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden bg-background text-foreground">
      <header className="app-drag flex flex-wrap items-center gap-2 border-b px-3 py-3 sm:gap-3 sm:px-4">
        {desktopBridge() ? <WindowChrome besideRail={rail} /> : null}
        <div className="flex min-w-fit flex-1 items-center gap-1">
          <IconTooltip label={t`Back`}>
            <Link
              to="/app"
              aria-label={t`Back`}
              className={buttonVariants({
                variant: "ghost",
                size: "icon",
                className: `app-no-drag text-muted-foreground ${rail ? "md:hidden" : ""}`,
              })}
            >
              <ChevronLeft />
            </Link>
          </IconTooltip>
          <SectionHeading as="h2" variant="title">
            <Trans>Calendar</Trans>
          </SectionHeading>
          <span className="ms-2 text-body-sm text-muted-foreground">{headerRangeLabel}</span>
        </div>

        <div className="app-no-drag flex items-center gap-2">
          <div className="flex items-center gap-1">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setAnchor(startOfDayLocal(new Date()))}
            >
              <Trans>Today</Trans>
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t`Previous`}
              onClick={() => stepRange(-1)}
            >
              <ChevronLeft />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t`Next`}
              onClick={() => stepRange(1)}
            >
              <ChevronRight />
            </Button>
          </div>

          <ToggleGroup
            variant="segmented"
            size="sm"
            spacing={1}
            value={[mode]}
            onValueChange={(values) => {
              const next = values[0];
              focusDay.current = null;
              if (next === "month" || next === "agenda") setMode(next);
            }}
          >
            <ToggleGroupItem value="month">
              <Trans>Month</Trans>
            </ToggleGroupItem>
            <ToggleGroupItem value="agenda">
              <Trans>Agenda</Trans>
            </ToggleGroupItem>
          </ToggleGroup>

          {!(
            mode === "agenda" &&
            !rangeQuery.error &&
            !rangeQuery.isPending &&
            entries.length === 0
          ) ? (
            <Button size="sm" onClick={() => setCreating(true)}>
              <Plus data-icon="inline-start" aria-hidden="true" />
              <Trans>New</Trans>
            </Button>
          ) : null}
        </div>
      </header>

      <main
        className={
          mode === "month"
            ? "flex min-h-0 flex-1 flex-col overflow-hidden"
            : "min-h-0 flex-1 overflow-y-auto p-4 sm:p-6"
        }
      >
        {rangeQuery.error ? (
          <div className={mode === "month" ? "p-4 sm:p-6" : ""}>
            <Notice tone="error">{errorText(rangeQuery.error)}</Notice>
          </div>
        ) : rangeQuery.isPending ? (
          <div className="flex flex-1 items-center justify-center py-12">
            <Spinner />
          </div>
        ) : mode === "month" ? (
          <div className="flex min-h-0 flex-1 flex-col bg-background">
            <div className="grid shrink-0 grid-cols-7 border-b border-border bg-muted/30">
              {range.days.slice(0, 7).map((day) => (
                <div
                  key={day.getDay()}
                  className="px-2.5 py-2 text-label font-medium text-muted-foreground"
                >
                  {i18n.date(day, { weekday: "short" })}
                </div>
              ))}
            </div>
            <div className="grid min-h-0 flex-1 grid-cols-7 grid-rows-[repeat(6,minmax(min-content,1fr))] divide-x divide-y divide-border overflow-y-auto">
              {range.days.map((day) => {
                const key = localDateKey(day);
                const inMonth = day.getMonth() === anchor.getMonth();
                const isToday = key === todayKey;
                const dayEntries = entriesByDay.get(key) ?? [];
                const hidden = dayEntries.length - 4;
                const date = i18n.date(day, { weekday: "long", month: "long", day: "numeric" });
                return (
                  <div
                    key={key}
                    className={`min-h-24 p-1.5 ${inMonth ? "bg-background" : "bg-muted/20 text-muted-foreground"}`}
                  >
                    <div className="mb-1 flex items-center justify-end">
                      <span
                        className={`inline-flex size-6 items-center justify-center rounded-full text-caption tabular-nums ${
                          isToday
                            ? "bg-primary font-medium text-primary-foreground"
                            : "text-muted-foreground"
                        }`}
                      >
                        {day.getDate()}
                      </span>
                    </div>
                    <div className="flex flex-col gap-1">
                      {dayEntries.slice(0, 4).map((entry) => (
                        <button
                          key={entry.id}
                          type="button"
                          onClick={() => setSelectedEntry(entry)}
                          className={`flex items-center gap-1 truncate rounded-sm px-1.5 py-0.5 text-start text-caption font-medium transition-colors ${entryPillClasses(entry)}`}
                        >
                          <span className="truncate">{entry.title}</span>
                        </button>
                      ))}
                      {hidden > 0 ? (
                        <button
                          type="button"
                          aria-label={t`+${hidden}: show all entries on ${date}`}
                          onClick={() => {
                            focusDay.current = key;
                            setAnchor(day);
                            setMode("agenda");
                          }}
                          className="rounded-sm px-1.5 py-0.5 text-start text-caption text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                        >
                          +{hidden}
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : entries.length === 0 ? (
          <Empty className="py-16">
            <EmptyHeader>
              <EmptyMedia>
                <WorkspaceAppIllustration app="calendar" />
              </EmptyMedia>
              <EmptyTitle>
                <Trans>Nothing scheduled</Trans>
              </EmptyTitle>
            </EmptyHeader>
            <EmptyContent className="flex-row flex-wrap justify-center gap-2">
              <Button onClick={() => setCreating(true)}>
                <Plus data-icon="inline-start" aria-hidden="true" />
                <Trans>New event</Trans>
              </Button>
              <AskBotButton bots={bots} prompt={t`Schedule an event on my calendar for `} />
            </EmptyContent>
          </Empty>
        ) : (
          <div className="mx-auto flex max-w-2xl flex-col gap-6">
            {range.days.map((day) => {
              const key = localDateKey(day);
              const dayEntries = entriesByDay.get(key) ?? [];
              if (dayEntries.length === 0) return null;
              return (
                <section key={key} className="flex flex-col gap-2">
                  <div
                    ref={(heading) => {
                      if (!heading || focusDay.current !== key) return;
                      focusDay.current = null;
                      if (document.activeElement === document.body) heading.focus();
                    }}
                    tabIndex={-1}
                    className="text-label font-medium text-muted-foreground outline-none"
                  >
                    {i18n.date(day, {
                      weekday: "long",
                      month: "short",
                      day: "numeric",
                    })}
                  </div>
                  <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                    {dayEntries.map((entry) => (
                      <button
                        key={entry.id}
                        type="button"
                        onClick={() => setSelectedEntry(entry)}
                        className="flex w-full items-center justify-between gap-4 px-4 py-3 text-start transition-colors hover:bg-accent/50"
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span
                            aria-hidden="true"
                            className={`size-2 shrink-0 rounded-full ${entryDotClasses(entry)}`}
                          />
                          <div className="min-w-0">
                            <div className="truncate text-body font-medium text-foreground">
                              {entry.title}
                            </div>
                            {entry.notes ? (
                              <div className="truncate text-body-sm text-muted-foreground">
                                {entry.notes}
                              </div>
                            ) : null}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <Badge variant="secondary">
                            {entry.source === "routine"
                              ? t`Routine`
                              : entry.source === "meeting" || entry.source === "meeting_booking"
                                ? t`Meeting`
                                : t`Entry`}
                          </Badge>
                          <span className="max-w-40 text-end text-body-sm tabular-nums text-muted-foreground sm:max-w-none">
                            {formatEntryTime(entry, t`All day`, i18n.locale)}
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                </section>
              );
            })}
          </div>
        )}
      </main>

      <CreateCalendarEntryDialog
        open={creating}
        onOpenChange={setCreating}
        onSaved={() => void rangeQuery.refetch()}
      />

      {selectedEntry ? (
        <CalendarEntryDetailDialog
          entry={entries.find((item) => item.id === selectedEntry.id) ?? selectedEntry}
          collectionsEnabled={collectionsEnabled}
          onClose={() => setSelectedEntry(null)}
          onChanged={() => {
            setSelectedEntry(null);
            void rangeQuery.refetch();
          }}
        />
      ) : null}
    </div>
  );
}

function CreateCalendarEntryDialog({
  open,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const { t } = useLingui();
  const [title, setTitle] = useState("");
  const [allDay, setAllDay] = useState(false);
  const [startsAt, setStartsAt] = useState(() => toLocalDateTimeInput(new Date().toISOString()));
  const [endsAt, setEndsAt] = useState("");
  const [notes, setNotes] = useState("");

  useEffect(() => {
    if (!open) return;
    setTitle("");
    setAllDay(false);
    setStartsAt(toLocalDateTimeInput(new Date().toISOString()));
    setEndsAt("");
    setNotes("");
  }, [open]);

  const create = useSave({
    save: async (_: undefined, client) => {
      const startIso = parseLocalInputToIso(startsAt, allDay);
      if (!startIso) throw new ClientError("BAD_REQUEST", t`Choose a valid start date`);
      const endIso = endsAt ? parseEndInputToIso(endsAt, allDay) : null;
      if (endsAt && !endIso) throw new ClientError("BAD_REQUEST", t`Choose a valid end date`);
      await client.calendar.createEntry({
        title: title.trim(),
        startsAt: startIso,
        endsAt: endIso,
        allDay,
        notes: notes.trim() || null,
        status: "planned",
      });
    },
    failed: t`Could not create entry`,
    onSaved: () => {
      toast.success(t`Saved`);
      onOpenChange(false);
      onSaved();
    },
  });

  return (
    <Dialog open={open} onOpenChange={(next) => !create.pending && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>New calendar entry</Trans>
          </DialogTitle>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!title.trim()) return;
            create.run(undefined);
          }}
        >
          <fieldset className="min-w-0" disabled={create.pending}>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="cal-new-title">
                  <Trans>Title</Trans>
                </FieldLabel>
                <Input
                  id="cal-new-title"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={t`Entry title`}
                  required
                />
              </Field>
              <Field orientation="horizontal">
                <FieldLabel htmlFor="cal-new-allday">
                  <Trans>All day</Trans>
                </FieldLabel>
                <Switch
                  id="cal-new-allday"
                  checked={allDay}
                  onCheckedChange={(checked) => {
                    setAllDay(checked);
                    const currentIso =
                      parseLocalInputToIso(startsAt, allDay) ?? new Date().toISOString();
                    setStartsAt(
                      checked ? toLocalDateInput(currentIso) : toLocalDateTimeInput(currentIso),
                    );
                    setEndsAt("");
                  }}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="cal-new-start">
                  <Trans>Starts</Trans>
                </FieldLabel>
                <Input
                  id="cal-new-start"
                  type={allDay ? "date" : "datetime-local"}
                  value={startsAt}
                  onChange={(e) => setStartsAt(e.target.value)}
                  required
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="cal-new-end">
                  <Trans>Ends</Trans>
                </FieldLabel>
                <Input
                  id="cal-new-end"
                  type={allDay ? "date" : "datetime-local"}
                  min={startsAt}
                  value={endsAt}
                  onChange={(e) => setEndsAt(e.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="cal-new-notes">
                  <Trans>Notes</Trans>
                </FieldLabel>
                <Textarea
                  id="cal-new-notes"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  rows={3}
                />
              </Field>
              <DialogFooter>
                <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
                  <Trans>Cancel</Trans>
                </Button>
                <Button type="submit" disabled={create.pending || !title.trim()}>
                  <Trans>Save</Trans>
                </Button>
              </DialogFooter>
            </FieldGroup>
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CalendarEntryDetailDialog({
  entry,
  collectionsEnabled,
  onClose,
  onChanged,
}: {
  entry: CalendarEntry;
  collectionsEnabled: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { t, i18n } = useLingui();
  const statusLabels: Record<CalendarEntryStatus, string> = {
    planned: t`Planned`,
    done: t`Done`,
    cancelled: t`Cancelled`,
  };
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [title, setTitle] = useState("");
  const [allDay, setAllDay] = useState(false);
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [status, setStatus] = useState<CalendarEntryStatus>("planned");
  const [notes, setNotes] = useState("");
  const [opened, setOpened] = useState(() => editValues(entry));

  function beginEdit() {
    const values = editValues(entry);
    setOpened(values);
    setTitle(values.title);
    setAllDay(values.allDay);
    setStartsAt(values.startsAt);
    setEndsAt(values.endsAt);
    setStatus(values.status);
    setNotes(values.notes);
    setEditing(true);
  }

  const update = useSave({
    save: async (_: undefined, client) => {
      if (!entry.recordId) return;
      const startIso = parseLocalInputToIso(startsAt, allDay);
      if (!startIso) throw new ClientError("BAD_REQUEST", t`Choose a valid start date`);
      const endIso = endsAt ? parseEndInputToIso(endsAt, allDay) : null;
      if (endsAt && !endIso) throw new ClientError("BAD_REQUEST", t`Choose a valid end date`);
      const timesChanged =
        allDay !== opened.allDay || startsAt !== opened.startsAt || endsAt !== opened.endsAt;
      // Send only what was changed here, so a change made elsewhere meanwhile is not undone.
      const changes = {
        ...(title.trim() !== opened.title.trim() ? { title: title.trim() } : {}),
        ...(timesChanged ? { startsAt: startIso, endsAt: endIso, allDay } : {}),
        ...(status !== opened.status ? { status } : {}),
        ...(notes.trim() !== opened.notes.trim() ? { notes: notes.trim() || null } : {}),
      };
      if (Object.keys(changes).length === 0) return;
      await client.calendar.updateEntry({ recordId: entry.recordId, ...changes });
    },
    failed: t`Could not update entry`,
    onSaved: () => {
      toast.success(t`Saved`);
      onChanged();
    },
  });

  const remove = useSave({
    save: async (_: undefined, client) => {
      if (!entry.recordId) return;
      await client.calendar.deleteEntry({ recordId: entry.recordId });
    },
    failed: t`Could not delete entry`,
    onSaved: () => {
      toast.success(t`Deleted`);
      onChanged();
    },
  });

  return (
    <>
      <Dialog open onOpenChange={(open) => !open && !update.pending && onClose()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editing ? t`Edit entry` : entry.title}</DialogTitle>
          </DialogHeader>

          {!editing ? (
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center gap-2 text-body-sm text-muted-foreground">
                {formatEntryDetails(entry, t`All day`, i18n.locale).map((label) => (
                  <span key={label}>{label}</span>
                ))}
                {entry.status ? (
                  <Badge variant="secondary">{statusLabels[entry.status]}</Badge>
                ) : null}
              </div>

              {entry.notes ? (
                <p className="whitespace-pre-wrap text-body text-foreground">{entry.notes}</p>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                <div className="flex items-center gap-2">
                  {entry.collectionId && collectionsEnabled ? (
                    <Link
                      to={`/app/collections/${encodeURIComponent(entry.collectionId)}`}
                      className={buttonVariants({ variant: "secondary", size: "sm" })}
                      onClick={onClose}
                    >
                      <ExternalLink data-icon="inline-start" aria-hidden="true" />
                      <Trans>Open in Lists</Trans>
                    </Link>
                  ) : null}
                  {entry.routineId && entry.botId ? (
                    <Link
                      to={`/app/${encodeURIComponent(entry.botId)}`}
                      className={buttonVariants({ variant: "secondary", size: "sm" })}
                      onClick={onClose}
                    >
                      <ExternalLink data-icon="inline-start" aria-hidden="true" />
                      <Trans>Open bot</Trans>
                    </Link>
                  ) : null}
                </div>

                {entry.editable && entry.recordId ? (
                  <Button variant="secondary" size="sm" onClick={beginEdit}>
                    <Pencil data-icon="inline-start" aria-hidden="true" />
                    <Trans>Edit</Trans>
                  </Button>
                ) : null}
              </div>
            </div>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (!title.trim()) return;
                update.run(undefined);
              }}
            >
              <fieldset className="min-w-0" disabled={update.pending}>
                <FieldGroup>
                  <Field>
                    <FieldLabel htmlFor="cal-edit-title">
                      <Trans>Title</Trans>
                    </FieldLabel>
                    <Input
                      id="cal-edit-title"
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      required
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="cal-edit-status">
                      <Trans>Status</Trans>
                    </FieldLabel>
                    <OptionSelect<CalendarEntryStatus>
                      id="cal-edit-status"
                      value={status}
                      onValueChange={(value) => value && setStatus(value)}
                      options={Object.entries(statusLabels).map(([value, label]) => ({
                        value: value as CalendarEntryStatus,
                        label,
                      }))}
                    />
                  </Field>
                  <Field orientation="horizontal">
                    <FieldLabel htmlFor="cal-edit-allday">
                      <Trans>All day</Trans>
                    </FieldLabel>
                    <Switch
                      id="cal-edit-allday"
                      checked={allDay}
                      onCheckedChange={(checked) => {
                        setAllDay(checked);
                        const currentIso = parseLocalInputToIso(startsAt, allDay) ?? entry.startsAt;
                        setStartsAt(
                          checked ? toLocalDateInput(currentIso) : toLocalDateTimeInput(currentIso),
                        );
                        setEndsAt("");
                      }}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="cal-edit-start">
                      <Trans>Starts</Trans>
                    </FieldLabel>
                    <Input
                      id="cal-edit-start"
                      type={allDay ? "date" : "datetime-local"}
                      value={startsAt}
                      onChange={(e) => setStartsAt(e.target.value)}
                      required
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="cal-edit-end">
                      <Trans>Ends</Trans>
                    </FieldLabel>
                    <Input
                      id="cal-edit-end"
                      type={allDay ? "date" : "datetime-local"}
                      min={startsAt}
                      value={endsAt}
                      onChange={(e) => setEndsAt(e.target.value)}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="cal-edit-notes">
                      <Trans>Notes</Trans>
                    </FieldLabel>
                    <Textarea
                      id="cal-edit-notes"
                      value={notes}
                      onChange={(e) => setNotes(e.target.value)}
                      rows={3}
                    />
                  </Field>
                  <div className="flex items-center justify-between pt-2">
                    <Button
                      type="button"
                      variant="destructive-secondary"
                      size="sm"
                      onClick={() => setConfirmDelete(true)}
                    >
                      <Trash2 data-icon="inline-start" aria-hidden="true" />
                      <Trans>Delete</Trans>
                    </Button>
                    <div className="flex gap-2">
                      <Button type="button" variant="secondary" onClick={() => setEditing(false)}>
                        <Trans>Cancel</Trans>
                      </Button>
                      <Button type="submit" disabled={update.pending || !title.trim()}>
                        <Trans>Save</Trans>
                      </Button>
                    </div>
                  </div>
                </FieldGroup>
              </fieldset>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmDelete}
        busy={remove.pending}
        onCancel={() => setConfirmDelete(false)}
        title={<Trans>Delete calendar entry?</Trans>}
        description={<Trans>This removes the entry from your calendar.</Trans>}
        confirmLabel={<Trans>Delete</Trans>}
        onConfirm={() => remove.run(undefined)}
      />
    </>
  );
}
