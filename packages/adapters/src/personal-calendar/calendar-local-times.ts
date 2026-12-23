import { CalendarResults } from "@rakazo/contracts";
import { offsetDateTime } from "@rakazo/core";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A calendar read with each instant as `timeZone`'s clock time and offset, so no model converts from stale zone rules. */
export function calendarTimesIn(action: string, data: unknown, timeZone: string): unknown {
  const local = (value: string) =>
    DAY.test(value) ? value : offsetDateTime(new Date(value), timeZone);
  if (action === "list_calendar_events") {
    const result = CalendarResults.list_calendar_events.parse(data);
    return {
      ...result,
      // An all-day event is a date, even when a provider could only give its UTC boundaries.
      events: result.events.map((event) =>
        event.allDay
          ? event
          : {
              ...event,
              start: local(event.start),
              end: local(event.end),
              ...(event.recurrence?.originalStart && {
                recurrence: {
                  ...event.recurrence,
                  originalStart: local(event.recurrence.originalStart),
                },
              }),
            },
      ),
    };
  }
  if (action === "list_reminders") {
    const result = CalendarResults.list_reminders.parse(data);
    return {
      ...result,
      reminders: result.reminders?.map((reminder) => ({
        ...reminder,
        ...(reminder.due && { due: local(reminder.due) }),
      })),
    };
  }
  return data;
}
