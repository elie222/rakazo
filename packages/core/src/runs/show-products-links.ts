import { cloudAgentHttpsUrl } from "../integrations/cloud-agent.js";

/** What open_path opens as a page rather than a workspace file, as its handler decides. */
export const HTTP_LINK = /^https?:\/\//i;

/** The addresses a show_products call writes into its photos and links, as the tool accepts them. */
export function productLinks(args: Record<string, unknown>): string[] {
  const items = Array.isArray(args.items) ? args.items : [];
  const venues = Array.isArray(args.venues) ? args.venues : [];
  return items
    .flatMap((item: Record<string, unknown> | null) => [
      item?.href,
      ...(Array.isArray(item?.images) ? item.images : []),
    ])
    .concat(venues.map((venue: Record<string, unknown> | null) => venue?.url))
    .filter((link): link is string => typeof link === "string" && !!cloudAgentHttpsUrl(link));
}
