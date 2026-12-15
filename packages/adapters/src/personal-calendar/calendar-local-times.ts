import { CalendarOperation, CalendarResults } from "@rakazo/contracts";
import { offsetDateTime, zonedDateTime } from "@rakazo/core";
import { calendarOffsetRefusal } from "./personal-calendar.tool-definition.js";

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

const OFFSET = /(Z|([+-])(\d{2}):?(\d{2}))$/i;

function offsetError(field: string, value: string, timeZone: string) {
  const written = OFFSET.exec(value);
  if (!written) return undefined;
  const local = offsetDateTime(new Date(value), timeZone);
  const actual = local.slice(-6);
  const sent = written[2] ? `${written[2]}${written[3]}:${written[4]}` : "+00:00";
  if (sent.replace("-00:00", "+00:00") === actual) return undefined;
  // The clock time as written, moved past the gap when a clock change skips it.
  const sameClock = zonedDateTime(value.slice(0, 19), timeZone);
  return calendarOffsetRefusal(field, sent, timeZone, {
    sameClock: offsetDateTime(sameClock ?? new Date(value), timeZone),
    sameMoment: local,
  });
}

/** Why a calendar write is refused: a time whose offset is not the one its zone has then. */
export function calendarOffsetError(operation: CalendarOperation): string | undefined {
  if (operation.action === "create_calendar_event") {
    const { timing } = operation.input.event;
    if (timing.allDay) return undefined;
    // Both at once: correcting the start alone can put it after an end still to be corrected.
    const errors = [
      offsetError("start", timing.start, timing.timeZone),
      offsetError("end", timing.end, timing.timeZone),
    ].filter(Boolean);
    return errors.length ? errors.join(" ") : undefined;
  }
  if (operation.action === "create_reminder" && operation.input.due)
    return offsetError("due.at", operation.input.due.at, operation.input.due.timeZone);
  return undefined;
}

/** Why a calendar write would be refused by its handler, known before the owner is asked to approve it. */
export function calendarWriteRefusal(name: string, args: unknown): string | undefined {
  if (name !== "create_calendar_event" && name !== "create_reminder") return undefined;
  const operation = CalendarOperation.safeParse({ action: name, input: args });
  if (!operation.success) return operation.error.issues[0]?.message ?? "Invalid calendar request.";
  return calendarOffsetError(operation.data);
}
