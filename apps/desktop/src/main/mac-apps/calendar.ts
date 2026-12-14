import type { CalendarRef } from "@rakazo/contracts";
import { CalendarInfo, CalendarOperation, isReminderOperation } from "@rakazo/contracts";
import { desktopLocale, t } from "../i18n.js";
import type { MacAppHandler } from "./mac-apps.js";
import { accountLabel, cut, helperFailure, ok, UNAVAILABLE } from "./mac-apps.js";

type Draft = Extract<CalendarOperation, { action: "create_calendar_event" }>["input"]["event"];

const sameCalendar = (info: CalendarInfo, ref: CalendarRef) =>
  info.source === ref.source &&
  info.accountId === ref.accountId &&
  info.calendarId === ref.calendarId;

function eventPreview(event: Draft, calendar: CalendarInfo) {
  const { timing, recurrence } = event;
  const locale = desktopLocale();
  const format = (options: Intl.DateTimeFormatOptions, date: Date) =>
    new Intl.DateTimeFormat(locale, options).format(date);
  const dateOptions: Intl.DateTimeFormatOptions = {
    dateStyle: "medium",
    ...(timing.allDay ? {} : { timeStyle: "short" }),
    timeZone: timing.allDay ? "UTC" : timing.timeZone,
  };
  const start = new Date(timing.start);
  // All-day end is exclusive in storage and inclusive in the confirmation.
  const end = timing.allDay ? new Date(Date.parse(timing.end) - 86_400_000) : new Date(timing.end);
  let startLabel = format(dateOptions, start);
  let endLabel = format(dateOptions, end);
  if (!timing.allDay && startLabel === endLabel && start.getTime() !== end.getTime()) {
    // A clock rollback can put different instants in the same displayed minute.
    const withOffset: Intl.DateTimeFormatOptions = {
      dateStyle: "medium",
      timeStyle: "long",
      timeZone: timing.timeZone,
    };
    startLabel = format(withOffset, start);
    endLabel = format(withOffset, end);
  }
  const range = startLabel === endLabel ? startLabel : `${startLabel} – ${endLabel}`;
  const repeat =
    recurrence &&
    (recurrence.frequency === "daily"
      ? t("Repeats every {interval} day(s)", { interval: recurrence.interval })
      : t("Repeats every {interval} week(s)", { interval: recurrence.interval }));
  return [
    event.title,
    accountLabel(calendar),
    range,
    timing.allDay ? t("All day") : timing.timeZone,
    event.location,
    event.notes,
    repeat,
    recurrence?.count && t("{count} occurrences", { count: recurrence.count }),
  ]
    .filter(Boolean)
    .join("\n");
}

/** Event calendars in the Mac's Calendar app. Reminders are a separate app with its own handler. */
export const calendarHandler: MacAppHandler = {
  async prepare(input, { helper, confirm }) {
    const parsed = CalendarOperation.safeParse(input);
    if (!parsed.success) return UNAVAILABLE;
    const operation = parsed.data;
    if (isReminderOperation(operation)) return { status: "unsupported" };

    const access = await helper("access");
    if (!access.ok) return helperFailure(access);
    const listed = await helper("calendars");
    if (!listed.ok) return helperFailure(listed);
    const calendars = (Array.isArray(listed.data) ? listed.data : []).flatMap((entry) => {
      const { name, accountName } = (entry ?? {}) as Record<string, unknown>;
      const info = CalendarInfo.safeParse({
        ...(entry as object),
        name: cut(name),
        accountName: cut(accountName),
      });
      return info.success ? [info.data] : [];
    });

    if (operation.action === "list_calendars") {
      const { source, accountId } = operation.input;
      if (source !== "device") return UNAVAILABLE;
      if (!(await confirm({ title: t("Share calendar names?"), detail: "", action: t("Allow") })))
        return { status: "cancelled" };
      const entries = calendars.filter((info) => !accountId || info.accountId === accountId);
      return {
        perform: async () =>
          ok({ calendars: entries.slice(0, 200), truncated: entries.length > 200 }),
      };
    }

    const { calendar } = operation.input;
    const info = calendars.find((entry) => sameCalendar(entry, calendar));
    if (calendar.source !== "device" || !info) return UNAVAILABLE;
    const target = { accountId: calendar.accountId, calendarId: calendar.calendarId };

    if (operation.action === "list_calendar_events") {
      const { from, to } = operation.input.window;
      const local = new Intl.DateTimeFormat(desktopLocale(), {
        dateStyle: "medium",
        timeStyle: "long",
      });
      if (
        !(await confirm({
          title: t("Read calendar events?"),
          detail: [
            accountLabel(info),
            local.format(new Date(from)),
            local.format(new Date(to)),
            local.resolvedOptions().timeZone,
          ].join("\n"),
          action: t("Allow"),
        }))
      )
        return { status: "cancelled" };
      return {
        perform: async () => {
          const events = await helper("events", { target, from, to });
          if (!events.ok) return helperFailure(events);
          const list = (Array.isArray(events.data) ? events.data : []).map((event) => ({
            ...(event as object),
            title: cut((event as { title?: unknown } | null)?.title),
            calendar,
          }));
          return ok({ events: list.slice(0, 100), truncated: list.length > 100 });
        },
      };
    }

    if (!info.writable) return { status: "denied" };
    const { event } = operation.input;
    if (
      !(await confirm({
        title: t("Add calendar event?"),
        detail: eventPreview(event, info),
        action: t("Add"),
      }))
    )
      return { status: "cancelled" };
    return {
      perform: async () => {
        const saved = await helper("create-event", { target, draft: event });
        if (!saved.ok) return helperFailure(saved, true);
        return typeof saved.data === "string"
          ? ok({ id: saved.data, calendar })
          : { status: "uncertain" };
      },
    };
  },
};
