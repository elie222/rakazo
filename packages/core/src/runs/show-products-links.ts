/** What open_path opens as a page rather than a workspace file, as its handler decides. */
export const HTTP_LINK = /^https?:\/\//i;

/** The http(s) addresses a show_products call writes into its photos and links. */
export function productLinks(args: Record<string, unknown>): string[] {
  const items = Array.isArray(args.items) ? args.items : [];
  return items
    .flatMap((item: Record<string, unknown> | null) => [
      item?.href,
      ...(Array.isArray(item?.images) ? item.images : []),
    ])
    .filter((link): link is string => typeof link === "string" && HTTP_LINK.test(link.trim()));
}
