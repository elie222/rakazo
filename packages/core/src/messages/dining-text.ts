import { DiningBlockSchema } from "@rakazo/contracts";
import { flatProductText, productLinkHref } from "./product-text.js";

export function diningCard(block: unknown) {
  const parsed = DiningBlockSchema.safeParse(block);
  if (!parsed.success) return undefined;
  const { partySize, date, venues } = parsed.data;
  const names = venues.map((venue) => flatProductText(venue.name) ?? "");
  return {
    partySize,
    date,
    heading: `Table for ${partySize} on ${date}`,
    venues: venues.map((venue, index) => {
      const name = names[index]!;
      const href = productLinkHref(flatProductText(venue.url));
      const shared = names.indexOf(name) !== names.lastIndexOf(name);
      return {
        name,
        place: shared ? href?.replace(/^https:\/\//i, "") : undefined,
        href,
        times: [...new Set(venue.times)].sort(),
      };
    }),
  };
}

export function diningTextLines(block: unknown, { links = true, markdown = false } = {}): string[] {
  const card = diningCard(block);
  if (!card) return [];
  return [
    card.heading,
    ...card.venues.map(
      ({ name, href, times }) =>
        `${markdown ? `\`${name.replaceAll("`", "'")}\`` : name}: ${times.join(", ")}${links && href ? ` (${markdown ? `<${new URL(href).href}>` : href})` : ""}`,
    ),
  ];
}
