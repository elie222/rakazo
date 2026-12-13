import { t } from "@lingui/core/macro";
import type { DiningBlock } from "@rakazo/contracts";

export function diningHeading({ partySize, date }: DiningBlock, locale: string): string {
  const day = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`));
  return t`Table for ${partySize}, ${day}`;
}

export function bookTableText(
  { partySize, date }: DiningBlock,
  { name, url }: DiningBlock["venues"][number],
  time: string,
): string {
  return t`Book a table for ${partySize} at "${name}" on ${date} at ${time}: ${url}`;
}
