import { t } from "@lingui/core/macro";
import { diningCard } from "@rakazo/core";

export function diningCardView(block: unknown, mention?: string) {
  const card = diningCard(block);
  if (!card) return undefined;
  const { partySize, date } = card;
  const to = mention ? `@${mention} ` : "";
  const venues = card.venues.map(({ name, place, href, times }) => {
    const venue = name.replaceAll("@", "＠");
    const link = href?.replaceAll("@", "%40");
    return {
      name,
      place,
      href,
      slots: times.map((time) => ({
        time,
        label: t`Book ${time} at ${name}`,
        draft: link
          ? `${to}${t`Book a table for ${partySize} at "${venue}" on ${date} at ${time}: ${link}`}`
          : undefined,
      })),
    };
  });
  return {
    heading: card.heading,
    venues,
    drafts: venues.flatMap((venue) => venue.slots.flatMap((slot) => slot.draft ?? [])),
  };
}
