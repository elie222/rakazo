import { describe, expect, it } from "vitest";
import { expandCalendarObject } from "./ical-events.js";

const window = {
  from: new Date("2026-11-18T00:00:00Z"),
  through: new Date("2026-12-02T00:00:00Z"),
};
const isMeeting = (candidate: string) =>
  /^https:\/\/(?:[\w-]+\.)?(?:zoom\.us|meet\.google\.com|teams\.microsoft\.com)\//u.test(candidate);

const brussels = [
  "BEGIN:VTIMEZONE",
  "TZID:Europe/Brussels",
  "BEGIN:DAYLIGHT",
  "TZOFFSETFROM:+0100",
  "TZOFFSETTO:+0200",
  "DTSTART:19810329T020000",
  "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
  "TZNAME:CEST",
  "END:DAYLIGHT",
  "BEGIN:STANDARD",
  "TZOFFSETFROM:+0200",
  "TZOFFSETTO:+0100",
  "DTSTART:19961027T030000",
  "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
  "TZNAME:CET",
  "END:STANDARD",
  "END:VTIMEZONE",
];

function calendar(...lines: string[]) {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", ...lines, "END:VCALENDAR"].join(
    "\r\n",
  );
}

describe("expandCalendarObject", () => {
  it("reads a one-off meeting with its link in the location and its time zone", () => {
    const text = calendar(
      ...brussels,
      "BEGIN:VEVENT",
      "UID:one-off@example.test",
      "DTSTAMP:20261101T000000Z",
      "DTSTART;TZID=Europe/Brussels:20261120T100000",
      "DTEND;TZID=Europe/Brussels:20261120T110000",
      "SUMMARY:Design review",
      "ORGANIZER:mailto:owner@example.test",
      "ATTENDEE;CN=Team:mailto:team@example.test",
      "LOCATION:https://example.zoom.us/j/123456789?pwd=abc.",
      "END:VEVENT",
    );
    expect(expandCalendarObject(text, window, isMeeting)).toEqual([
      {
        uid: "one-off@example.test",
        recurrenceId: null,
        recurring: false,
        title: "Design review",
        participantEmails: ["owner@example.test", "team@example.test"],
        startsAt: new Date("2026-11-20T09:00:00Z"),
        endsAt: new Date("2026-11-20T10:00:00Z"),
        meetingUrl: "https://example.zoom.us/j/123456789?pwd=abc",
        cancelled: false,
        declined: false,
      },
    ]);
  });

  it("preserves trailing punctuation in a structured meeting passcode", () => {
    const url = "https://example.zoom.us/j/123456789?pwd=abc!";
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:structured",
      "DTSTART:20261120T100000Z",
      "DTEND:20261120T110000Z",
      `URL:${url}`,
      "END:VEVENT",
    );
    expect(expandCalendarObject(text, window, isMeeting)[0]?.meetingUrl).toBe(url);
  });

  it("finds the link in the description when the location is a room", () => {
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:room@example.test",
      "DTSTAMP:20261101T000000Z",
      "DTSTART:20261121T150000Z",
      "DTEND:20261121T153000Z",
      "LOCATION:Room 4",
      "DESCRIPTION:Agenda first.\\nJoin: <https://meet.google.com/abc-defg-hij>\\nThanks",
      "END:VEVENT",
    );
    expect(expandCalendarObject(text, window, isMeeting)[0]?.meetingUrl).toBe(
      "https://meet.google.com/abc-defg-hij",
    );
  });

  it("expands a weekly series with an exception, a moved occurrence and a cancelled one", () => {
    const text = calendar(
      ...brussels,
      "BEGIN:VEVENT",
      "UID:weekly@example.test",
      "DTSTAMP:20261101T000000Z",
      "DTSTART;TZID=Europe/Brussels:20250106T093000",
      "DTEND;TZID=Europe/Brussels:20250106T100000",
      "RRULE:FREQ=WEEKLY;BYDAY=MO",
      "EXDATE;TZID=Europe/Brussels:20261123T093000",
      "SUMMARY:Standup",
      "URL:https://meet.google.com/abc-defg-hij",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:weekly@example.test",
      "DTSTAMP:20261101T000000Z",
      "RECURRENCE-ID;TZID=Europe/Brussels:20261130T093000",
      "DTSTART;TZID=Europe/Brussels:20261201T140000",
      "DTEND;TZID=Europe/Brussels:20261201T143000",
      "SUMMARY:Standup (moved)",
      "URL:https://meet.google.com/abc-defg-hij",
      "END:VEVENT",
    );
    const occurrences = expandCalendarObject(text, window, isMeeting);
    expect(
      occurrences.map(({ title, startsAt, recurrenceId, recurring }) => ({
        title,
        startsAt: startsAt.toISOString(),
        recurrenceId,
        recurring,
      })),
    ).toEqual([
      {
        title: "Standup (moved)",
        startsAt: "2026-12-01T13:00:00.000Z",
        recurrenceId: "2026-11-30T08:30:00.000Z",
        recurring: true,
      },
    ]);
  });

  it("marks cancelled and declined occurrences", () => {
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:declined@example.test",
      "DTSTAMP:20261101T000000Z",
      "DTSTART:20261125T150000Z",
      "DTEND:20261125T160000Z",
      "URL:https://example.zoom.us/j/123456789",
      "ATTENDEE;PARTSTAT=DECLINED;CN=Me:mailto:Me@Example.test",
      "ATTENDEE;PARTSTAT=ACCEPTED:mailto:someone@example.test",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:cancelled@example.test",
      "DTSTAMP:20261101T000000Z",
      "DTSTART:20261126T150000Z",
      "DTEND:20261126T160000Z",
      "STATUS:CANCELLED",
      "URL:https://example.zoom.us/j/123456789",
      "END:VEVENT",
    );
    const [declined, cancelled] = expandCalendarObject(text, window, isMeeting, [
      "me@example.test",
    ]);
    expect(declined).toMatchObject({ declined: true, cancelled: false });
    expect(cancelled).toMatchObject({ declined: false, cancelled: true });
  });

  it("keeps timed entries without meeting links and skips all-day entries", () => {
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:holiday@example.test",
      "DTSTAMP:20261101T000000Z",
      "DTSTART;VALUE=DATE:20261124",
      "DTEND;VALUE=DATE:20261125",
      "URL:https://example.zoom.us/j/123456789",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:lunch@example.test",
      "DTSTAMP:20261101T000000Z",
      "DTSTART:20261124T120000Z",
      "DTEND:20261124T130000Z",
      "LOCATION:https://example.test/not-a-meeting",
      "END:VEVENT",
    );
    expect(expandCalendarObject(text, window, isMeeting)).toMatchObject([
      { uid: "lunch@example.test", meetingUrl: null },
    ]);
  });

  it("keeps the phase of an hourly series older than the scan limit", () => {
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:old",
      "DTSTART:20101118T011500Z",
      "DTEND:20101118T014500Z",
      "RRULE:FREQ=HOURLY;INTERVAL=2",
      "END:VEVENT",
    );
    const events = expandCalendarObject(text, window, isMeeting);
    expect(events[0]?.startsAt).toEqual(new Date("2026-11-18T01:15:00Z"));
    expect(events).toHaveLength(168);
  });

  it("shares recurrence work across different calendar objects in a sync", () => {
    const budget = { remaining: 3 };
    const series = (uid: string) =>
      calendar(
        "BEGIN:VEVENT",
        `UID:${uid}`,
        "DTSTART:20261119T110000Z",
        "DTEND:20261119T120000Z",
        "RRULE:FREQ=DAILY;COUNT=1",
        "END:VEVENT",
      );
    let incomplete = false;
    const options = {
      ...window,
      budget,
      onIncomplete: () => {
        incomplete = true;
      },
    };
    expect(expandCalendarObject(series("first"), options, isMeeting)).toHaveLength(1);
    expect(incomplete).toBe(false);
    expandCalendarObject(series("second"), options, isMeeting);
    expect(incomplete).toBe(true);
    expect(expandCalendarObject(series("third"), options, isMeeting)).toHaveLength(0);
  });
  it("skips malformed calendar data", () => {
    expect(expandCalendarObject("BEGIN:VCALENDAR\r\nnot ical", window, isMeeting)).toEqual([]);
  });

  it("keeps an occurrence moved into the window from a slot well before it", () => {
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:monthly@example.test",
      "DTSTAMP:20261001T000000Z",
      "DTSTART:20261002T090000Z",
      "DTEND:20261002T093000Z",
      "RRULE:FREQ=MONTHLY;BYMONTHDAY=2",
      "SUMMARY:Review",
      "URL:https://meet.google.com/abc-defg-hij",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:monthly@example.test",
      "DTSTAMP:20261001T000000Z",
      "RECURRENCE-ID:20261102T090000Z",
      "DTSTART:20261120T090000Z",
      "DTEND:20261120T093000Z",
      "SUMMARY:Review (moved)",
      "URL:https://meet.google.com/abc-defg-hij",
      "END:VEVENT",
    );
    expect(expandCalendarObject(text, window, isMeeting)).toMatchObject([
      {
        title: "Review (moved)",
        startsAt: new Date("2026-11-20T09:00:00Z"),
        recurrenceId: "2026-11-02T09:00:00.000Z",
      },
    ]);
  });

  it.each([
    ["20261108T100000Z", "20261129T100000Z", "20261129T110000Z", "2026-11-15T10:00:00.000Z"],
    ["20261129T100000Z", "20261108T100000Z", "20261108T110000Z", "2026-12-27T10:00:00.000Z"],
  ])("finds future occurrences after a range shift from %s to %s", (slot, start, end, original) => {
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:range@example.test",
      "DTSTART:20261101T100000Z",
      "DTEND:20261101T110000Z",
      "RRULE:FREQ=WEEKLY",
      "SUMMARY:Weekly review",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:range@example.test",
      `RECURRENCE-ID;RANGE=THISANDFUTURE:${slot}`,
      `DTSTART:${start}`,
      `DTEND:${end}`,
      "SUMMARY:Moved weekly review",
      "END:VEVENT",
    );
    const day = {
      from: new Date("2026-12-06T00:00:00Z"),
      through: new Date("2026-12-06T23:59:59Z"),
    };
    expect(expandCalendarObject(text, day, isMeeting)).toMatchObject([
      {
        title: "Moved weekly review",
        startsAt: new Date("2026-12-06T10:00:00Z"),
        endsAt: new Date("2026-12-06T11:00:00Z"),
        recurrenceId: original,
      },
    ]);
  });

  it("replaces a slot named in another time zone than the series", () => {
    // As DAVx5 stored a change made on a phone set to Brussels for a series kept in Tokyo time.
    const override = (slot: string, ...lines: string[]) => [
      "BEGIN:VEVENT",
      "UID:tokyo@example.test",
      `RECURRENCE-ID;TZID=Europe/Brussels:${slot}`,
      ...lines,
      "END:VEVENT",
    ];
    const text = calendar(
      ...brussels,
      "BEGIN:VEVENT",
      "UID:tokyo@example.test",
      "DTSTART;TZID=Asia/Tokyo:20261118T180000",
      "DTEND;TZID=Asia/Tokyo:20261118T190000",
      "RRULE:FREQ=DAILY;COUNT=3",
      "END:VEVENT",
      ...override(
        "20261119T100000",
        "DTSTART;TZID=Europe/Brussels:20261119T150000",
        "DTEND;TZID=Europe/Brussels:20261119T160000",
      ),
      ...override(
        "20261120T100000",
        "DTSTART;TZID=Europe/Brussels:20261120T100000",
        "DTEND;TZID=Europe/Brussels:20261120T110000",
        "STATUS:CANCELLED",
      ),
    );
    expect(
      expandCalendarObject(text, window, isMeeting).map(
        ({ startsAt, recurrenceId, cancelled }) => ({
          startsAt: startsAt.toISOString(),
          recurrenceId,
          cancelled,
        }),
      ),
    ).toEqual([
      {
        startsAt: "2026-11-18T09:00:00.000Z",
        recurrenceId: "2026-11-18T09:00:00.000Z",
        cancelled: false,
      },
      {
        startsAt: "2026-11-19T14:00:00.000Z",
        recurrenceId: "2026-11-19T09:00:00.000Z",
        cancelled: false,
      },
      {
        startsAt: "2026-11-20T09:00:00.000Z",
        recurrenceId: "2026-11-20T09:00:00.000Z",
        cancelled: true,
      },
    ]);
  });

  it("changes one slot when another shares the local time an override names", () => {
    const text = calendar(
      ...brussels,
      "BEGIN:VEVENT",
      "UID:hourly@example.test",
      "DTSTART;TZID=Europe/Brussels:20261119T090000",
      "DTEND;TZID=Europe/Brussels:20261119T093000",
      "RRULE:FREQ=HOURLY;COUNT=12",
      "END:VEVENT",
      // 18:00 in Tokyo is the 10:00 slot in Brussels, not the 18:00 one.
      "BEGIN:VEVENT",
      "UID:hourly@example.test",
      "RECURRENCE-ID;TZID=Asia/Tokyo:20261119T180000",
      "DTSTART;TZID=Asia/Tokyo:20261119T180000",
      "DTEND;TZID=Asia/Tokyo:20261119T183000",
      "STATUS:CANCELLED",
      "END:VEVENT",
    );
    const found = expandCalendarObject(text, window, isMeeting);
    expect(found).toHaveLength(12);
    expect(
      found.filter(({ cancelled }) => cancelled).map(({ recurrenceId }) => recurrenceId),
    ).toEqual(["2026-11-19T09:00:00.000Z"]);
  });

  it("reads a slot without a zone in the series' zone when it moved in from outside the scan", () => {
    const text = calendar(
      ...brussels,
      "BEGIN:VEVENT",
      "UID:moved-in@example.test",
      "DTSTART;TZID=Europe/Brussels:20261102T100000",
      "DTEND;TZID=Europe/Brussels:20261102T110000",
      "RRULE:FREQ=MONTHLY;COUNT=1",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:moved-in@example.test",
      "RECURRENCE-ID:20261102T100000",
      "DTSTART;TZID=Europe/Brussels:20261119T100000",
      "DTEND;TZID=Europe/Brussels:20261119T110000",
      "END:VEVENT",
    );
    for (const timeZone of [undefined, "Asia/Tokyo"])
      expect(
        expandCalendarObject(text, { ...window, timeZone }, isMeeting).map(
          ({ startsAt, recurrenceId }) => ({ startsAt: startsAt.toISOString(), recurrenceId }),
        ),
      ).toEqual([
        { startsAt: "2026-11-19T09:00:00.000Z", recurrenceId: "2026-11-02T09:00:00.000Z" },
      ]);
  });

  it("keeps an occurrence invited without its series", () => {
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:series@example.test",
      "DTSTAMP:20261101T000000Z",
      "RECURRENCE-ID:20261127T090000Z",
      "DTSTART:20261127T090000Z",
      "DTEND:20261127T093000Z",
      "URL:https://teams.microsoft.com/l/meetup-join/abc",
      "END:VEVENT",
    );
    expect(expandCalendarObject(text, window, isMeeting)).toMatchObject([
      { recurring: true, recurrenceId: "2026-11-27T09:00:00.000Z" },
    ]);
  });
});

describe("time zones without VTIMEZONE", () => {
  it("uses the first occurrence of a repeated local time in the calendar zone", () => {
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:fall",
      "DTSTART:20261025T023000",
      "DTEND:20261025T033000",
      "END:VEVENT",
    );
    expect(
      expandCalendarObject(
        text,
        {
          from: new Date("2026-10-24"),
          through: new Date("2026-10-26"),
          timeZone: "Europe/Brussels",
        },
        isMeeting,
      )[0]?.startsAt,
    ).toEqual(new Date("2026-10-25T00:30:00Z"));
  });

  it.each([
    { reason: "missing UID", uid: [], timeZone: "Europe/Brussels" },
    { reason: "unknown timezone", uid: ["UID:custom"], timeZone: "Private/Unknown" },
    { reason: "missing timezone", uid: ["UID:custom"], timeZone: undefined },
  ])("preserves bookings on an incomplete read ($reason)", ({ uid, timeZone }) => {
    const text = calendar(
      "BEGIN:VEVENT",
      ...uid,
      "DTSTART:20261120T100000",
      "DTEND:20261120T110000",
      "END:VEVENT",
    );
    let incomplete = false;
    expect(
      expandCalendarObject(
        text,
        {
          ...window,
          timeZone,
          onIncomplete: () => {
            incomplete = true;
          },
        },
        isMeeting,
      ),
    ).toEqual([]);
    expect(incomplete).toBe(true);
  });
  it("reads an IANA TZID with the runtime's zone data", () => {
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:ny@example.test",
      "DTSTAMP:20261101T000000Z",
      "DTSTART;TZID=America/New_York:20261120T100000",
      "DTEND;TZID=America/New_York:20261120T110000",
      "URL:https://example.zoom.us/j/123456789",
      "END:VEVENT",
    );
    expect(expandCalendarObject(text, window, isMeeting)[0]).toMatchObject({
      startsAt: new Date("2026-11-20T15:00:00Z"),
      endsAt: new Date("2026-11-20T16:00:00Z"),
    });
  });

  it.each([
    ["20260308T013000", "PT2H", "2026-03-08T08:30:00Z"],
    ["20261101T003000", "PT2H", "2026-11-01T06:30:00Z"],
    ["20260307T120000", "P1D", "2026-03-08T16:00:00Z"],
    ["20261031T120000", "P1D", "2026-11-01T17:00:00Z"],
    ["20260307T013000", "P1DT2H", "2026-03-08T08:30:00Z"],
    ["20260307T120000", "PT24H", "2026-03-08T17:00:00Z"],
  ])(
    "preserves nominal days and exact hours across a clock change (%s, %s)",
    (start, duration, end) => {
      const text = calendar(
        "BEGIN:VEVENT",
        "UID:duration@example.test",
        `DTSTART;TZID=America/New_York:${start}`,
        `DURATION:${duration}`,
        "END:VEVENT",
      );
      const events = expandCalendarObject(
        text,
        { from: new Date("2026-01-01T00:00:00Z"), through: new Date("2026-12-31T00:00:00Z") },
        isMeeting,
      );
      expect(events).toMatchObject([{ endsAt: new Date(end) }]);
    },
  );

  it("keeps an explicit end as written across a clock change", () => {
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:explicit-end@example.test",
      "DTSTART;TZID=America/New_York:20260308T013000",
      "DTEND;TZID=America/New_York:20260308T033000",
      "END:VEVENT",
    );
    expect(
      expandCalendarObject(
        text,
        { from: new Date("2026-03-08T00:00:00Z"), through: new Date("2026-03-09T00:00:00Z") },
        isMeeting,
      ),
    ).toMatchObject([
      { startsAt: new Date("2026-03-08T06:30:00Z"), endsAt: new Date("2026-03-08T07:30:00Z") },
    ]);
  });

  it("uses elapsed hours with an embedded VTIMEZONE", () => {
    const text = calendar(
      ...brussels,
      "BEGIN:VEVENT",
      "UID:embedded-zone-duration@example.test",
      "DTSTART;TZID=Europe/Brussels:20260329T013000",
      "DURATION:PT2H",
      "END:VEVENT",
    );
    expect(
      expandCalendarObject(
        text,
        { from: new Date("2026-03-29T00:00:00Z"), through: new Date("2026-03-30T00:00:00Z") },
        isMeeting,
      ),
    ).toMatchObject([
      { startsAt: new Date("2026-03-29T00:30:00Z"), endsAt: new Date("2026-03-29T02:30:00Z") },
    ]);
  });

  it("uses elapsed hours for each recurring occurrence with a duration", () => {
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:recurring-duration@example.test",
      "DTSTART;TZID=America/New_York:20260307T013000",
      "DURATION:PT2H",
      "RRULE:FREQ=DAILY;COUNT=2",
      "END:VEVENT",
    );
    const events = expandCalendarObject(
      text,
      { from: new Date("2026-03-07T00:00:00Z"), through: new Date("2026-03-09T00:00:00Z") },
      isMeeting,
    );
    expect(events).toMatchObject([
      { startsAt: new Date("2026-03-07T06:30:00Z"), endsAt: new Date("2026-03-07T08:30:00Z") },
      { startsAt: new Date("2026-03-08T06:30:00Z"), endsAt: new Date("2026-03-08T08:30:00Z") },
    ]);
  });

  it.each([undefined, "Europe/Brussels"])(
    "ends a meeting given as a duration in its own zone with calendar zone %s",
    (timeZone) => {
      const text = calendar(
        "BEGIN:VEVENT",
        "UID:duration@example.test",
        "DTSTART;TZID=America/New_York:20261120T100000",
        "DURATION:PT1H",
        "END:VEVENT",
      );
      expect(expandCalendarObject(text, { ...window, timeZone }, isMeeting)).toMatchObject([
        {
          startsAt: new Date("2026-11-20T15:00:00Z"),
          endsAt: new Date("2026-11-20T16:00:00Z"),
        },
      ]);
    },
  );
});

it.each([undefined, "UTC"])("keeps the series TZID with calendar zone %s", (timeZone) => {
  const text = calendar(
    "BEGIN:VEVENT",
    "UID:daily",
    "DTSTART;TZID=Europe/Brussels:20261120T090000",
    "DTEND;TZID=Europe/Brussels:20261120T093000",
    "RRULE:FREQ=DAILY;COUNT=2",
    "END:VEVENT",
  );
  const events = expandCalendarObject(text, { ...window, timeZone }, isMeeting);
  expect(events).toMatchObject(
    [20, 21].map((day) => ({
      startsAt: new Date(`2026-11-${day}T08:00:00Z`),
      endsAt: new Date(`2026-11-${day}T08:30:00Z`),
      recurrenceId: `2026-11-${day}T08:00:00.000Z`,
    })),
  );
});

it("only counts confirmed commitments of this account, including an ongoing first event", () => {
  const read = (participation: string, extra = "", status = "CONFIRMED", owned = false) =>
    expandCalendarObject(
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:one",
        "DTSTART:20261117T230000Z",
        "DTEND:20261118T010000Z",
        "SUMMARY:Planning",
        status && `STATUS:${status}`,
        participation,
        extra,
        "END:VEVENT",
        "END:VCALENDAR",
      ]
        .filter(Boolean)
        .join("\r\n"),
      { ...window, busyOnly: owned ? "owned" : "shared" },
      () => false,
      ["me@example.test"],
    );
  const accepted = "ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example.test";
  expect(read(accepted)).toHaveLength(1);
  expect(read(accepted, "", "")).toHaveLength(1);
  expect(read("", "", "", true)).toHaveLength(1);
  expect(read("", "", "")).toEqual([]);
  expect(read("", "", "TENTATIVE", true)).toEqual([]);
  expect(read(accepted, "", "CANCELLED")).toEqual([]);
  expect(read("ORGANIZER:mailto:me@example.test")).toHaveLength(1);
  for (const extra of ["CLASS:PRIVATE", "TRANSP:TRANSPARENT"])
    expect(read(accepted, extra)).toEqual([]);
  expect(read("ATTENDEE;PARTSTAT=ACCEPTED:mailto:other@example.test")).toEqual([]);
  expect(read("ATTENDEE;PARTSTAT=DECLINED:mailto:me@example.test")).toEqual([]);
});
