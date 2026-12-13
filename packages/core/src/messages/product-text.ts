import type { ProductItem } from "@rakazo/contracts";
import { DiningBlockSchema, isRoutineWatchHttpsUrl, ProductsBlock } from "@rakazo/contracts";
import { cloudAgentHttpsUrl } from "../integrations/cloud-agent.js";
import { stripDirectionalControls } from "./text-safety.js";

/**
 * A product field as text-only readers show it: one line, directional controls dropped. Joiners
 * stay: emoji and joined scripts need them.
 */
export const flatProductText = (value: string | undefined) =>
  (value &&
    stripDirectionalControls(value)
      .replace(/[\s\p{Cc}]+/gu, " ")
      .trim()) ||
  undefined;

/**
 * A products block as plain lines (title, variant, price, stock, store, link), one per item, for
 * text-only readers, so a sold-out item never reads as one to buy.
 */
export function productTextLines(block: unknown, { links = true } = {}): string[] {
  const parsed = ProductsBlock.safeParse(block);
  if (!parsed.success) return [];
  return parsed.data.items.flatMap((item) => {
    const title = flatProductText(item.title);
    if (!title) return [];
    const variant = flatProductText(item.variant);
    const details = [flatProductText(item.price), item.inStock === false ? "out of stock" : ""]
      .filter(Boolean)
      .join(", ");
    const store = flatProductText(item.store);
    const href = links ? flatProductText(item.href) : undefined;
    return [
      `${title}${variant ? ` (${variant})` : ""}${details ? `: ${details}` : ""}${store ? ` (${store})` : ""}${href ? ` (${href})` : ""}`,
    ];
  });
}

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

/** The store a card names: the one the bot gave, else the link's host, or nothing if it has neither. */
export function productStoreName({ store, href }: Pick<ProductItem, "store" | "href">) {
  if (store) return store;
  return href && URL.canParse(href) ? new URL(href).hostname.replace(/^www\./, "") : undefined;
}

/** The link a card may open: a credential-free HTTPS address, whatever a stored block holds. */
export const productLinkHref = (href: string | undefined) => cloudAgentHttpsUrl(href);

/** The photos a card may load: a stored or imported block can hold any address. */
export const productPhotos = (item: Pick<ProductItem, "images">) =>
  item.images.filter((src) => cloudAgentHttpsUrl(src));

/** The longest address a watch takes; see RoutineWatch.url. */
const WATCH_URL_MAX = 2_000;

/**
 * The address a restock watch may check for an item, by the watch's own rule, with the fragment
 * dropped first since a server never sees it.
 */
export function restockWatchUrl(href: string | undefined): string | undefined {
  if (!href || href.length > WATCH_URL_MAX || !URL.canParse(href)) return undefined;
  const url = new URL(href);
  url.hash = "";
  return isRoutineWatchHttpsUrl(url.href) && url.href.length <= WATCH_URL_MAX
    ? url.href
    : undefined;
}

/**
 * How a card shows an item's stock: sold out, whether to add an out-of-stock badge (only when the
 * bot gave none), and the address a restock watch would check.
 */
export function productRestockCard(item: Pick<ProductItem, "inStock" | "badge" | "href">) {
  const soldOut = item.inStock === false;
  return {
    soldOut,
    outOfStockBadge: soldOut && !item.badge,
    watchUrl: soldOut ? restockWatchUrl(item.href) : undefined,
  };
}
