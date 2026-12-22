import { expect, test } from "vitest";
import { calendarTimesIn } from "./calendar-local-times.js";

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

test("the two occurrences of a repeated hour keep distinct instants", () => {
  const reminders = ["2024-11-03T05:30:00.125Z", "2024-11-03T06:30:00Z"].map((due) => ({
    id: due,
    title: "Call",
    due,
  }));
  expect(
    calendarTimesIn("list_reminders", { lists: [], reminders }, "America/New_York"),
  ).toMatchObject({
    reminders: [{ due: "2024-11-03T01:30:00.125-04:00" }, { due: "2024-11-03T01:30:00-05:00" }],
  });
});
