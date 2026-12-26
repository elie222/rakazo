import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { MeetingCalendarAccount } from "@rakazo/contracts";
import type { BusyOccurrence } from "@rakazo/core";
import { parseRetryAfter } from "@rakazo/core";
import { createSafeRemoteFetch } from "../../../mcp/remote-mcp.js";
import { CalDavClient, CalDavProtocolError } from "./caldav-client.js";
import { expandCalendarObject, recurrenceBudget } from "./ical-events.js";

class CalendarDeferred extends Error {
  constructor(readonly until: Date) {
    super("Calendar unavailable");
  }
}

async function withCalendars<T>(
  account: MeetingCalendarAccount,
  signal: AbortSignal,
  verify: () => Promise<void>,
  read: (
    client: CalDavClient,
    calendars: { owned: boolean; id: string; name: string; url: string; timeZone?: string }[],
    emails: string[],
  ) => Promise<T>,
) {
  const url = URL.parse(account.serverUrl);
  if (url?.protocol !== "https:" || url.username || url.password)
    throw new CalDavProtocolError("Invalid calendar address");
  const transport = createSafeRemoteFetch(undefined, undefined, { allowSafeRedirects: "manual" });
  try {
    const fetch = async (target: URL, init: RequestInit) => {
      signal.throwIfAborted();
      await verify();
      signal.throwIfAborted();
      const response = await transport(target, init);
      const wait = parseRetryAfter(response.headers.get("retry-after"), Date.now(), 365 * 86400000);
      if (!response.ok && wait) {
        await response.body?.cancel();
        throw new CalendarDeferred(new Date(Date.now() + wait));
      }
      return response;
    };
    const info = await new CalDavClient(account, fetch).discoverAccount(signal);
    const client = new CalDavClient({ ...account, ...info }, fetch);
    const emails = info.attendeeEmails.filter((email) => email.includes("@"));
    const calendars = (await client.calendars(signal)).map((calendar) => ({
      ...calendar,
      owned: calendar.owner === info.principal,
      id: createHash("sha256")
        .update(JSON.stringify([url.href, account.username, calendar.url]))
        .digest("hex"),
    }));
    return await read(
      client,
      calendars.filter((c) => c.owned || emails.length > 0),
      emails,
    );
  } finally {
    await transport.close();
  }
}

export function personalCalendars(
  account: MeetingCalendarAccount,
  signal: AbortSignal,
  verify: () => Promise<void>,
) {
  return withCalendars(account, signal, verify, async (_, calendars) =>
    calendars.map(({ id, name }) => ({ id, name })),
  );
}

export function readPersonalCalendar(
  account: MeetingCalendarAccount,
  id: string,
  now: number,
  signal: AbortSignal,
  verify: () => Promise<void>,
) {
  return withCalendars(account, signal, verify, async (client, calendars, emails) => {
    const calendar = calendars.find((c) => c.id === id);
    if (!calendar) throw new CalDavProtocolError("Calendar identity unavailable");
    let incomplete = false;
    const window = {
      from: new Date(now),
      through: new Date(now + 48 * 3600000),
      timeZone: calendar.timeZone,
      busyOnly: calendar.owned ? ("owned" as const) : ("shared" as const),
      budget: recurrenceBudget(),
      onIncomplete: () => {
        incomplete = true;
      },
    };
    const events: BusyOccurrence[] = [];
    for (const object of await client.events(calendar.url, window, signal)) {
      await setImmediate();
      signal.throwIfAborted();
      const version = object.etag || createHash("sha256").update(object.data).digest("hex");
      for (const event of expandCalendarObject(object.data, window, () => false, emails)) {
        if (event.cancelled || event.declined) continue;
        events.push({
          id: JSON.stringify([event.uid, event.recurrenceId]),
          version,
          title: event.title.slice(0, 200),
          start: event.startsAt.getTime(),
          end: event.endsAt.getTime(),
        });
      }
      if (incomplete || events.length > 2000)
        throw new CalDavProtocolError("Calendar report incomplete");
    }
    return events;
  });
}
