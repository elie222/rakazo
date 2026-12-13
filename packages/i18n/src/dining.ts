import { t } from "@lingui/core/macro";
import { diningCard } from "@rakazo/core";

export function diningHeading(
  { partySize, date }: { partySize: number; date: string },
  locale: string,
): string {
  const day = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`));
  return t`Table for ${partySize}, ${day}`;
}

export function diningCardView(block: unknown, locale: string) {
  const card = diningCard(block);
  if (!card) return undefined;
  const { partySize, date } = card;
  return {
    heading: diningHeading(card, locale),
    venues: card.venues.map(({ name, place, href, times }) => ({
      name,
      place,
      href,
      slots: times.map((time) => ({
        time,
        label: t`Book ${time} at ${name}`,
        draft: href
          ? t`Book a table for ${partySize} at "${name}" on ${date} at ${time}: ${href}`
          : undefined,
      })),
    })),
  };
}
