import { t } from "@lingui/core/macro";
import type { DiningSlot } from "@rakazo/contracts";

/** YYYY-MM-DD and HH:MM as a local date, so no time zone shifts the day. */
function localDate({ date, time }: { date: string; time?: string }) {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const [hour = 0, minute = 0] = time?.split(":").map(Number) ?? [];
  return new Date(year, month - 1, day, hour, minute);
}

/** "Fri 18 Dec" in the reader's language. */
export function diningDay(date: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
  }).format(localDate({ date }));
}

function diningTime(slot: DiningSlot, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(localDate(slot));
}

/** A chip label: the time alone on the asked day, else the day and time. */
export function diningSlotLabel(slot: DiningSlot, askedDate: string, locale: string): string {
  const time = diningTime(slot, locale);
  return slot.date === askedDate ? time : `${diningDay(slot.date, locale)} ${time}`;
}

/** What a tapped chip says: an ordinary request, so the bot books it in the browser itself. */
export function bookTableText(
  input: { venue: string; partySize: number; slot: DiningSlot },
  locale: string,
): string {
  const { venue, partySize, slot } = input;
  const when = `${diningDay(slot.date, locale)} ${diningTime(slot, locale)}`;
  return t`Book ${venue}, ${when}, table for ${partySize}`;
}
