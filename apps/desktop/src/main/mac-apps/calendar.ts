import type { CalendarRef } from "@rakazo/contracts";
import { CalendarInfo, CalendarOperation, isReminderOperation } from "@rakazo/contracts";
import type { MacAppHandler } from "./mac-apps.js";
import { cut, helperFailure, ok, oneLine, UNAVAILABLE } from "./mac-apps.js";

const sameCalendar = (info: CalendarInfo, ref: CalendarRef) =>
  info.source === ref.source &&
  info.accountId === ref.accountId &&
  info.calendarId === ref.calendarId;

/** Event calendars in the Mac's Calendar app. Reminders are a separate app with its own handler. */
export const calendarHandler: MacAppHandler = {
  async prepare(input, { helper }) {
    const parsed = CalendarOperation.safeParse(input);
    if (!parsed.success) return UNAVAILABLE;
    const operation = parsed.data;
    if (isReminderOperation(operation)) return { status: "unsupported" };

    if (operation.action === "list_calendars" && operation.input.source !== "device")
      return UNAVAILABLE;
    const access = await helper("access");
    if (!access.ok) return helperFailure(access);
    const listed = await helper("calendars");
    if (!listed.ok) return helperFailure(listed);
    const calendars = (Array.isArray(listed.data) ? listed.data : []).flatMap((entry) => {
      const { name, accountName } = (entry ?? {}) as Record<string, unknown>;
      const info = CalendarInfo.safeParse({
        ...(entry as object),
        name: cut(oneLine(name)),
        accountName: cut(oneLine(accountName)),
      });
      return info.success ? [info.data] : [];
    });

    if (operation.action === "list_calendars") {
      const { accountId } = operation.input;
      const entries = calendars.filter((info) => !accountId || info.accountId === accountId);
      return {
        perform: async () =>
          ok({ calendars: entries.slice(0, 200), truncated: entries.length > 200 }),
      };
    }

    const { calendar } = operation.input;
    const info = calendars.find((entry) => sameCalendar(entry, calendar));
    if (calendar.source !== "device" || !info?.name) return UNAVAILABLE;
    const target = { accountId: calendar.accountId, calendarId: calendar.calendarId };

    if (operation.action === "list_calendar_events") {
      const { from, to } = operation.input.window;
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
