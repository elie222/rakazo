import { t } from "@lingui/core/macro";
import type { DiningSlot, DiningVenue } from "@rakazo/contracts";

/** "Fri 18 Dec" in the reader's language. */
export function diningDay(date: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`));
}

function diningTime(slot: DiningSlot, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "UTC",
  }).format(new Date(`${slot.date}T${slot.time}:00Z`));
}

/** A chip label: the time alone on the asked day, else the day and time. */
export function diningSlotLabel(slot: DiningSlot, askedDate: string, locale: string): string {
  const time = diningTime(slot, locale);
  return slot.date === askedDate ? time : `${diningDay(slot.date, locale)} ${time}`;
}

/** What a tapped chip says: an ordinary request, so the bot books it in the browser itself. */
export function bookTableText(
  input: {
    venue: Pick<DiningVenue, "name" | "address" | "url">;
    partySize: number;
    slot: DiningSlot;
  },
  locale: string,
): string {
  const { venue: restaurant, partySize, slot } = input;
  const location = restaurant.address ?? restaurant.url;
  const venue = location ? `${restaurant.name} (${location})` : restaurant.name;
  const when = `${diningDay(slot.date, locale)} ${diningTime(slot, locale)}`;
  return t`Book ${venue}, ${when}, table for ${partySize}`;
}
