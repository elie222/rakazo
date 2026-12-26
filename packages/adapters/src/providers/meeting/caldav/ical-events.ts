import { getLogger } from "@rakazo/logging";
import ICAL from "ical.js";

/** One occurrence of a calendar object, before it is given a provider event ID. */
export interface ICalOccurrence {
  uid: string;
  /** The occurrence's original start (RECURRENCE-ID) in UTC, or null for a one-off event. */
  recurrenceId: string | null;
  recurring: boolean;
  title: string;
  startsAt: Date;
  endsAt: Date;
  meetingUrl: string | null;
  cancelled: boolean;
  declined: boolean;
  participantEmails: string[];
}

interface ICalWindow {
  from: Date;
  through: Date;
  timeZone?: string;
  busyOnly?: "owned" | "shared";
  lookupSlot?: string;
  budget?: { remaining: number };
  onIncomplete?: () => void;
}

/** Recognizes a supported meeting link in free text. Returns the link as written. */
type MeetingLinkMatcher = (candidate: string) => boolean;

export function recurrenceBudget() {
  return { remaining: 20_000 };
}
const MAX_CALENDAR_OBJECT_CHARS = 1024 * 1024;
const URL_PATTERN = /https:\/\/[^\s<>"'\\]+/giu;
// Calendars often move a single occurrence of a series by up to a few days.
const MOVED_OCCURRENCE_MARGIN_MS = 7 * 24 * 60 * 60_000;

function zoneOffsetMs(utc: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(utc));
  const part = (type: string) => Number(parts.find((item) => item.type === type)?.value);
  const local = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
  return local - Math.floor(utc / 1000) * 1000;
}

/** The TZID a time was written with. ical.js keeps it there; its typings omit it. */
function writtenZone(time: ICAL.Time): string | undefined {
  const { timezone } = time as ICAL.Time & { timezone?: unknown };
  return typeof timezone === "string" && timezone ? timezone : undefined;
}

/**
 * Some servers name an IANA zone in TZID without sending its VTIMEZONE. ical.js then reads
 * the time as floating, so convert it with the runtime's zone data instead.
 */
function toUtc(time: ICAL.Time, calendarZone?: string): Date {
  const tzid = writtenZone(time) ?? calendarZone;
  if (time.isDate || time.zone?.tzid !== "floating") return time.toJSDate();
  if (!tzid) throw new Error("Floating calendar time has no zone.");
  const wall = Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second);
  // An unknown zone makes the object incomplete. Never guess the server’s local time.
  // RFC 5545 uses the first instance of a repeated time and the pre-gap offset for missing times.
  const before = zoneOffsetMs(wall - 86400000, tzid);
  const candidate = wall - before;
  const actual = zoneOffsetMs(candidate, tzid);
  if (actual === before) return new Date(candidate);
  const adjusted = wall - actual;
  return new Date(zoneOffsetMs(adjusted, tzid) === actual ? adjusted : candidate);
}

function textValue(component: ICAL.Component, name: string): string {
  const value = component.getFirstPropertyValue(name);
  return typeof value === "string" ? value : "";
}

/** Finds the first supported meeting link in the fields calendar apps use for joining details. */
function findMeetingUrl(component: ICAL.Component, matches: MeetingLinkMatcher) {
  const fields = [
    textValue(component, "url"),
    ...component.getAllProperties("conference").map((property) => {
      const value = property.getFirstValue();
      return typeof value === "string" ? value : "";
    }),
    textValue(component, "x-google-conference"),
  ];
  for (const field of fields) {
    const url = field.trim();
    if (/^https:\/\/\S+$/iu.test(url) && matches(url)) return url;
  }
  for (const field of [textValue(component, "location"), textValue(component, "description")]) {
    for (const [raw] of field.matchAll(URL_PATTERN)) {
      const candidate = raw.replace(/[).,;:!?\]}>]+$/u, "");
      if (matches(candidate)) return candidate;
    }
  }
  return null;
}

function declinedBy(component: ICAL.Component, emails: ReadonlySet<string>) {
  if (!emails.size) return false;
  return component.getAllProperties("attendee").some((attendee) => {
    const value = attendee.getFirstValue();
    if (typeof value !== "string") return false;
    const email = value
      .replace(/^mailto:/iu, "")
      .trim()
      .toLowerCase();
    const status = attendee.getParameter("partstat");
    return emails.has(email) && typeof status === "string" && status.toUpperCase() === "DECLINED";
  });
}

/** RFC 5545 durations apply nominal weeks and days first, then exact sub-day time. */
function occurrenceEnd(
  item: ICAL.Event,
  startDate: ICAL.Time,
  endDate: ICAL.Time,
  startsAt: Date,
  timeZone?: string,
): Date {
  const zone = writtenZone(startDate) ?? timeZone;
  const duration = item.component.getFirstPropertyValue("duration");
  if (!(duration instanceof ICAL.Duration) || item.component.hasProperty("dtend"))
    return toUtc(endDate, zone);

  // ical.js adds hours in local wall time too, so a clock change can shorten or lengthen
  // a meeting. Keep the calendar-day part in its zone, then add elapsed time in UTC.
  const sign = duration.isNegative ? -1 : 1;
  const days = 7 * duration.weeks + duration.days;
  let dayEnd = startsAt;
  if (days) {
    const nominal = startDate.clone();
    nominal.day += sign * days;
    dayEnd = toUtc(nominal, zone);
  }
  const seconds = 3600 * duration.hours + 60 * duration.minutes + duration.seconds;
  return new Date(dayEnd.getTime() + sign * seconds * 1000);
}

function countsAsBusy(component: ICAL.Component, emails: ReadonlySet<string>, owned: boolean) {
  const organizer = textValue(component, "organizer")
    .replace(/^mailto:/iu, "")
    .trim()
    .toLowerCase();
  const accepted = component.getAllProperties("attendee").some((property) => {
    const address = property.getFirstValue();
    return (
      typeof address === "string" &&
      emails.has(
        address
          .replace(/^mailto:/iu, "")
          .trim()
          .toLowerCase(),
      ) &&
      String(property.getParameter("partstat")).toUpperCase() === "ACCEPTED"
    );
  });
  // An appointment without participants only proves availability on the owner's own calendar.
  const personal =
    owned && !component.hasProperty("organizer") && !component.hasProperty("attendee");
  return (
    (personal || emails.has(organizer) || accepted) &&
    !declinedBy(component, emails) &&
    ["", "PUBLIC"].includes(textValue(component, "class").toUpperCase()) &&
    ["", "OPAQUE"].includes(textValue(component, "transp").toUpperCase()) &&
    (!component.hasProperty("status") ||
      textValue(component, "status").toUpperCase() === "CONFIRMED")
  );
}

function occurrence(
  item: ICAL.Event,
  startDate: ICAL.Time,
  endDate: ICAL.Time,
  recurrenceId: ICAL.Time | null,
  recurring: boolean,
  matches: MeetingLinkMatcher,
  emails: ReadonlySet<string>,
  timeZone?: string,
  busyOnly?: ICalWindow["busyOnly"],
): ICalOccurrence | null {
  // All-day entries are not meetings a participant can join at a set time.
  if (startDate.isDate) return null;
  const component = item.component;
  if (busyOnly && !countsAsBusy(component, emails, busyOnly === "owned")) return null;
  const status = textValue(component, "status").toUpperCase();
  const startsAt = toUtc(startDate, timeZone);
  return {
    uid: item.uid,
    recurrenceId: recurrenceId ? toUtc(recurrenceId, timeZone).toISOString() : null,
    recurring,
    title: (item.summary ?? "").trim(),
    startsAt,
    endsAt: occurrenceEnd(item, startDate, endDate, startsAt, timeZone),
    meetingUrl: findMeetingUrl(component, matches),
    cancelled: status === "CANCELLED",
    declined: declinedBy(component, emails),
    participantEmails: [
      textValue(component, "organizer"),
      ...component.getAllProperties("attendee").map((property) => property.getFirstValue()),
    ].map((value) => (typeof value === "string" && /^mailto:/iu.test(value) ? value.slice(7) : "")),
  };
}

// For an unbounded, fixed hourly cadence, jump whole intervals without changing its phase.
// Counted or filtered rules must still start at DTSTART.
function hourlyStart(event: ICAL.Event, earliest: number) {
  const rules = event.component.getAllProperties("rrule");
  const rule = rules[0]?.getFirstValue();
  if (
    rules.length !== 1 ||
    !(rule instanceof ICAL.Recur) ||
    rule.freq !== "HOURLY" ||
    rule.count ||
    rule.until ||
    Object.keys(rule.parts).length ||
    event.startDate.zone.tzid !== "UTC"
  )
    return undefined;
  const start = event.startDate.toJSDate().getTime();
  const step = rule.interval * 3600000;
  if (!(step > 0) || earliest <= start) return undefined;
  return ICAL.Time.fromJSDate(new Date(start + Math.floor((earliest - start) / step) * step), true);
}

/**
 * Expands the events in one calendar object into the occurrences that start in a window.
 * Overridden occurrences (RECURRENCE-ID) replace the series' generated ones, and EXDATE
 * removes them, following RFC 5545. Malformed objects yield nothing.
 */
export function expandCalendarObject(
  text: string,
  window: ICalWindow,
  matches: MeetingLinkMatcher,
  attendeeEmails: readonly string[] = [],
): ICalOccurrence[] {
  function incomplete(reason: string) {
    window.onIncomplete?.();
    getLogger().warn("meeting.calendar_series_incomplete", { reason });
  }
  if (text.length > MAX_CALENDAR_OBJECT_CHARS) {
    incomplete("object_size");
    return [];
  }
  let root: ICAL.Component;
  try {
    root = new ICAL.Component(ICAL.parse(text) as unknown[]);
  } catch {
    incomplete("parse");
    return [];
  }
  const emails = new Set(attendeeEmails.map((email) => email.trim().toLowerCase()));
  const vevents = root.getAllSubcomponents("vevent");
  const byUid = new Map<string, { master?: ICAL.Component; exceptions: ICAL.Component[] }>();
  for (const vevent of vevents) {
    const uid = textValue(vevent, "uid");
    if (!uid.trim()) {
      incomplete("missing_uid");
      continue;
    }
    const group = byUid.get(uid) ?? { exceptions: [] };
    if (vevent.hasProperty("recurrence-id")) group.exceptions.push(vevent);
    else group.master ??= vevent;
    byUid.set(uid, group);
  }

  const results: ICalOccurrence[] = [];
  const inWindow = (value: ICalOccurrence | null): value is ICalOccurrence =>
    value !== null &&
    (window.busyOnly
      ? value.endsAt > window.from && value.startsAt < window.through
      : value.recurrenceId === window.lookupSlot ||
        (value.startsAt >= window.from && value.startsAt <= window.through));

  const budget = window.budget ?? recurrenceBudget();
  for (const { master, exceptions } of byUid.values()) {
    try {
      if (!master) {
        // An invitation to single occurrences arrives without its series.
        for (const exception of exceptions) {
          const event = new ICAL.Event(exception);
          const found = occurrence(
            event,
            event.startDate,
            event.endDate,
            event.recurrenceId,
            true,
            matches,
            emails,
            window.timeZone,
            window.busyOnly,
          );
          if (inWindow(found)) results.push(found);
        }
        continue;
      }
      // ical.js pairs an override with its slot by local time as written, so it only gets the ones
      // that also change later slots. The rest are paired by instant below.
      const event = new ICAL.Event(master, {
        exceptions: exceptions.filter((exception) => new ICAL.Event(exception).modifiesFuture()),
      });
      if (!event.isRecurring()) {
        const found = occurrence(
          event,
          event.startDate,
          event.endDate,
          null,
          false,
          matches,
          emails,
          window.timeZone,
          window.busyOnly,
        );
        if (inWindow(found)) results.push(found);
        continue;
      }

      // ical.js drops unresolved TZIDs when cloning the series start for generated slots.
      const tzid = master.getFirstProperty("dtstart")?.getParameter("tzid");
      const seriesZone = typeof tzid === "string" ? tzid : window.timeZone;
      const overrides = new Map<number, ICAL.Event>();
      let earliestShift = 0;
      let latestShift = 0;
      for (const exception of exceptions) {
        const override = new ICAL.Event(exception);
        if (!override.recurrenceId) continue;
        try {
          const slot = toUtc(override.recurrenceId, seriesZone).getTime();
          overrides.set(slot, override);
          if (override.modifiesFuture()) {
            const shift = toUtc(override.startDate, seriesZone).getTime() - slot;
            earliestShift = Math.min(earliestShift, shift);
            latestShift = Math.max(latestShift, shift);
          }
        } catch {
          incomplete("expansion");
        }
      }
      // RANGE=THISANDFUTURE moves subsequent slots too, potentially beyond the usual margin.
      // Search original slots that can move into the window, keeping the margin for zone changes.
      const lookback = window.busyOnly ? Math.max(0, event.duration.toSeconds() * 1000) : 0;
      const earliest = window.from.getTime() - MOVED_OCCURRENCE_MARGIN_MS - latestShift - lookback;
      const stopAfter = window.through.getTime() + MOVED_OCCURRENCE_MARGIN_MS - earliestShift;
      const iterator = event.iterator(hourlyStart(event, earliest));
      // A moved occurrence is kept by where it now starts, so overrides whose original slot the
      // scan below skips are read on their own.
      const scannedSlots = new Set<number>();
      while (budget.remaining > 0) {
        budget.remaining--;
        const next = iterator.next();
        if (!next) break;
        const original = toUtc(next, seriesZone).getTime();
        if (original > stopAfter) break;
        if (original < earliest) continue;
        scannedSlots.add(original);
        const override = overrides.get(original);
        const details = override
          ? {
              item: override,
              startDate: override.startDate,
              endDate: override.endDate,
              recurrenceId: next,
            }
          : event.getOccurrenceDetails(next);
        const found = occurrence(
          details.item,
          details.startDate,
          details.endDate,
          details.recurrenceId,
          true,
          matches,
          emails,
          seriesZone,
          window.busyOnly,
        );
        if (inWindow(found)) results.push(found);
      }
      if (!budget.remaining) {
        incomplete("scan_limit");
        break;
      }
      for (const [slot, moved] of overrides) {
        if (scannedSlots.has(slot)) continue;
        const found = occurrence(
          moved,
          moved.startDate,
          moved.endDate,
          moved.recurrenceId,
          true,
          matches,
          emails,
          seriesZone,
          window.busyOnly,
        );
        if (inWindow(found)) results.push(found);
      }
    } catch {
      incomplete("expansion");
    }
  }
  return results;
}
