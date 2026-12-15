import { CalendarOperation } from "@rakazo/contracts";
import { expect, test } from "vitest";
import {
  calendarOffsetError,
  calendarTimesIn,
  calendarWriteRefusal,
} from "./calendar-local-times.js";

const calendar = { source: "connected", accountId: "account", calendarId: "work" };

test("calendar reads state each instant as the account zone's clock time and offset", () => {
  const read = calendarTimesIn(
    "list_calendar_events",
    {
      events: [
        {
          id: "timed",
          calendar,
          title: "Review",
          start: "2024-01-15T17:00:00.000Z",
          end: "2024-07-15T17:30:00-04:00",
          allDay: false,
          timeZone: "Europe/Paris",
          recurrence: { seriesId: "series", originalStart: "2024-01-15T16:00:00Z" },
        },
        {
          id: "day",
          calendar,
          title: "Holiday",
          start: "2024-01-15",
          end: "2024-01-16",
          allDay: true,
        },
        {
          id: "day-boundaries",
          calendar,
          title: "Offsite",
          start: "2024-01-15T00:00:00.000Z",
          end: "2024-01-16T00:00:00.000Z",
          allDay: true,
        },
      ],
    },
    "America/New_York",
  );
  expect(read).toMatchObject({
    events: [
      {
        start: "2024-01-15T12:00:00-05:00",
        end: "2024-07-15T17:30:00-04:00",
        timeZone: "Europe/Paris",
        recurrence: { seriesId: "series", originalStart: "2024-01-15T11:00:00-05:00" },
      },
      { start: "2024-01-15", end: "2024-01-16" },
      { start: "2024-01-15T00:00:00.000Z", end: "2024-01-16T00:00:00.000Z" },
    ],
  });

  const reminders = calendarTimesIn(
    "list_reminders",
    {
      lists: [],
      reminders: [
        { id: "timed", title: "Call", due: "2024-01-15T04:30:00Z" },
        { id: "day", title: "Renew", due: "2024-01-20" },
        { id: "open", title: "Someday" },
      ],
    },
    "Australia/Adelaide",
  );
  expect(reminders).toMatchObject({
    reminders: [{ due: "2024-01-15T15:00:00+10:30" }, { due: "2024-01-20" }, { id: "open" }],
  });
});

test("a calendar write is refused when its offset is not the zone's at that time", () => {
  const event = (start: string, end: string, allDay = false) =>
    calendarOffsetError(
      CalendarOperation.parse({
        action: "create_calendar_event",
        input: {
          calendar,
          event: { title: "Review", timing: { allDay, start, end, timeZone: "America/New_York" } },
        },
      }),
    );
  expect(event("2024-01-15T10:00:00-05:00", "2024-01-15T11:00:00-05:00")).toBeUndefined();
  expect(event("2024-11-03T01:30:00-04:00", "2024-11-03T01:30:00-05:00")).toBeUndefined();
  expect(event("2024-01-15", "2024-01-16", true)).toBeUndefined();
  expect(
    calendarOffsetError(
      CalendarOperation.parse({
        action: "create_reminder",
        input: {
          list: { accountId: "account", listId: "list" },
          title: "Call",
          due: { at: "2024-01-15T15:00:00-00:00", timeZone: "UTC" },
        },
      }),
    ),
  ).toBeUndefined();
  expect(event("2024-01-15T10:00:00-04:00", "2024-01-15T11:00:00-05:00")).toContain(
    "start is written with offset -04:00, which America/New_York does not have then. Nothing was saved. For that clock time send 2024-01-15T10:00:00-05:00; for that exact moment send 2024-01-15T09:00:00-05:00.",
  );
  // 02:30 is skipped that night; either suggestion is a time the zone has.
  expect(event("2024-03-10T02:30:00-05:00", "2024-03-10T05:00:00-04:00")).toContain(
    "For that clock time send 2024-03-10T03:30:00-04:00; for that exact moment send 2024-03-10T03:30:00-04:00.",
  );
  expect(event("2024-01-15T10:00:00-05:00", "2024-01-15T16:00:00Z")).toContain(
    "end is written with offset +00:00",
  );

  const reminder = (at: string) =>
    calendarOffsetError(
      CalendarOperation.parse({
        action: "create_reminder",
        input: {
          list: { accountId: "account", listId: "list" },
          title: "Call",
          due: { at, timeZone: "Australia/Adelaide" },
        },
      }),
    );
  expect(reminder("2024-01-15T15:00:00+10:30")).toBeUndefined();
  expect(reminder("2024-01-15T15:00:00+09:30")).toContain("due.at is written with offset +09:30");
});

test("a calendar write the handler would refuse is known before approval", () => {
  const event = (start: string, end: string) => ({
    calendar,
    event: { title: "Review", timing: { allDay: false, start, end, timeZone: "America/New_York" } },
  });
  const write = (start: string, end: string) =>
    calendarWriteRefusal("create_calendar_event", event(start, end));
  expect(write("2024-01-15T10:00:00-05:00", "2024-01-15T10:30:00-05:00")).toBeUndefined();
  expect(write("2024-01-15T10:00:00-05:00", "2024-01-15T10:30:00-04:00")).toContain(
    "The end must follow the start",
  );
  const both = write("2024-01-15T10:00:00-04:00", "2024-01-15T10:30:00-04:00");
  expect(both).toContain("For that clock time send 2024-01-15T10:00:00-05:00");
  expect(both).toContain("For that clock time send 2024-01-15T10:30:00-05:00");
  expect(calendarWriteRefusal("list_calendar_events", {})).toBeUndefined();
});
