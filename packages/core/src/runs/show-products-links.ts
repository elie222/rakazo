import { cloudAgentHttpsUrl } from "../integrations/cloud-agent.js";

/** What open_path opens as a page rather than a workspace file, as its handler decides. */
export const HTTP_LINK = /^https?:\/\//i;

/** The addresses a show_products call writes into its photos and links, as the tool accepts them. */
export function productLinks(args: Record<string, unknown>): string[] {
  const items = Array.isArray(args.items) ? args.items : [];
  return items
    .flatMap((item: Record<string, unknown> | null) => [
      item?.href,
      ...(Array.isArray(item?.images) ? item.images : []),
    ])
    .filter((link): link is string => typeof link === "string" && !!cloudAgentHttpsUrl(link));
}

/** The addresses a show_restaurants call writes into its photos and links. */
export function restaurantLinks(args: Record<string, unknown>): string[] {
  const venues = Array.isArray(args.venues) ? args.venues : [];
  return venues
    .flatMap((venue: Record<string, unknown> | null) => [venue?.url, venue?.photo])
    .filter((link): link is string => typeof link === "string" && !!cloudAgentHttpsUrl(link));
}
