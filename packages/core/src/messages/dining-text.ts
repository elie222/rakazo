import { DiningBlockSchema } from "@rakazo/contracts";
import { flatProductText } from "./product-text.js";

/**
 * A dining block as plain lines for readers without cards (chat apps, history): one restaurant
 * per line with the open times the bot saw, so nothing implies a table it did not see.
 */
export function diningTextLines(block: unknown): string[] {
  const parsed = DiningBlockSchema.safeParse(block);
  if (!parsed.success) return [];
  return parsed.data.venues.flatMap((venue) => {
    const name = flatProductText(venue.name);
    if (!name) return [];
    const open = venue.slots.map((slot) => `${slot.date} ${slot.time}`).join(", ");
    const detail = [
      venue.rating === undefined ? "" : `${venue.rating}/5`,
      venue.price ? "$".repeat(venue.price) : "",
      open ? `open ${open}` : "no open times seen",
      flatProductText(venue.url),
    ].filter(Boolean);
    return [`${name} (${detail.join(", ")})`];
  });
}
