import type { CalendarEntry, CreateCalendarEntryInput } from "@rakazo/contracts";
import { wallClock, zonedDateTime } from "@rakazo/core/routine-presets";
import type { Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rpc } from "../api/client.ts";

function plusDays(day: string, count: number) {
  const date = new Date(day);
  if (!Number.isFinite(date.getTime())) throw new Refusal("Choose a valid date.");
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

function at(value: string, zone: string) {
  const date = zonedDateTime(value, zone);
  if (!date || !wallClock(date, zone).startsWith(value))
    throw new Refusal("Choose a valid date and time.");
  return date.toISOString();
}

function calendarRow(entry: CalendarEntry, zone: string, format: Intl.DateTimeFormat) {
  const start = new Date(entry.startsAt);
  const end = entry.endsAt ? new Date(entry.endsAt) : null;
  const local = (date: Date) => wallClock(date, zone).slice(0, entry.allDay ? 10 : 16);
  // The final occupied instant is on the previous day only for a midnight end.
  const last = end && entry.allDay ? new Date(Math.max(+start, +end - 1)) : end;
  return {
    id: entry.id,
    record: entry.editable && entry.source === "collection" ? (entry.recordId ?? "") : "",
    title: entry.title,
    notes: entry.notes ?? "",
    status: entry.status ?? "planned",
    allDay: entry.allDay,
    start: local(start),
    end: last ? local(last) : "",
    startsAt: entry.startsAt,
    endsAt: entry.endsAt ?? "",
    detail: format.format(start),
  };
}

export const workspaceCalendarSources: Pick<
  Sources,
  "calendarRows" | "saveCalendarEntry" | "deleteCalendarEntry"
> = {
  calendarRows: async ([space, timeZone, startDay], store) => {
    const zone = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    const now = wallClock(new Date(), zone).slice(0, 16);
    const firstDay = startDay || now.slice(0, 10);
    const entries = space
      ? await rpc(
          store,
          "calendar/range",
          { from: at(firstDay, zone), to: at(plusDays(firstDay, 30), zone) },
          { space },
        )
      : [];
    const day = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: zone });
    const time = new Intl.DateTimeFormat("en-US", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: zone,
    });
    return {
      zone,
      firstDay,
      now: firstDay + now.slice(10),
      items: entries.map((entry) => calendarRow(entry, zone, entry.allDay ? day : time)),
    };
  },
  saveCalendarEntry: (
    [space, zone, record, title, start, end, allDay, notes, status, originalStart, originalEnd],
    store,
  ) =>
    reply(async () => {
      // Reuse untouched instants. A minute picker cannot express seconds or a DST fold.
      const startsAt = originalStart || at(start, zone);
      const endsAt = originalEnd || (end ? at(allDay ? plusDays(end, 1) : end, zone) : null);
      if (endsAt && Date.parse(startsAt) >= Date.parse(endsAt))
        throw new Refusal("Choose an end after the start.");
      if (status !== "planned" && status !== "done" && status !== "cancelled")
        throw new Refusal("Choose an event status.");
      const draft: CreateCalendarEntryInput = {
        title: title.trim(),
        startsAt,
        endsAt,
        allDay,
        notes: notes.trim() || null,
        status,
      };
      if (record)
        await rpc(store, "calendar/updateEntry", { ...draft, recordId: record }, { space });
      else await rpc(store, "calendar/createEntry", draft, { space });
    }),
  deleteCalendarEntry: ([space, recordId], store) =>
    reply(async () => {
      await rpc(store, "calendar/deleteEntry", { recordId }, { space });
    }),
};
