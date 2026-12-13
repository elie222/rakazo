import { t } from "@lingui/core/macro";
import { diningCard } from "@rakazo/core";

export function diningCardView(block: unknown, locale: string) {
  const card = diningCard(block);
  if (!card) return undefined;
  const { partySize, date } = card;
  const day = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`));
  const venues = card.venues.map(({ name, place, href, times }, index) => {
    const position = index + 1;
    const title = card.venues.length > 1 ? `${position}. ${name}` : name;
    return {
      name: title,
      place,
      href,
      slots: times.map((time) => ({
        time,
        label: t`Book ${time} at ${title}`,
        draft: href
          ? card.venues.length > 1
            ? t`Book a table for ${partySize} at restaurant ${position} on ${date} at ${time}.`
            : t`Book a table for ${partySize} at this restaurant on ${date} at ${time}.`
          : undefined,
      })),
    };
  });
  return {
    heading: t`Table for ${partySize}, ${day}`,
    venues,
    drafts: venues.flatMap((venue) => venue.slots.flatMap((slot) => slot.draft ?? [])),
  };
}
