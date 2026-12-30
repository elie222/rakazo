import type { ProductItem } from "@rakazo/contracts";
import { isBlockedHostname, isRoutineWatchHttpsUrl, normalizeHost } from "@rakazo/contracts";
import { cloudAgentHttpsUrl } from "../integrations/cloud-agent.js";
import { flatProductText } from "./product-text.js";

/** The store a card names: the one the bot gave, else the link's host, or nothing if it has neither. */
export function productStoreName({ store, href }: Pick<ProductItem, "store" | "href">) {
  if (store) return store;
  return href && URL.canParse(href) ? new URL(href).hostname.replace(/^www\./, "") : undefined;
}

/** The link a card may open: a credential-free HTTPS address, whatever a stored block holds. */
export const productLinkHref = (href: string | undefined) => cloudAgentHttpsUrl(href);

/** Reject local names and non-public literals before passing photos to the device. */
export function productPhotoUrl(src: string): string | undefined {
  if (!cloudAgentHttpsUrl(src)) return undefined;
  const host = normalizeHost(new URL(src).hostname);
  if (isBlockedHostname(host) || (!host.includes(".") && !host.includes(":"))) return undefined;
  return src;
}

/** The photos a card may load: a stored or imported block can hold any address. */
export const productPhotos = (item: Pick<ProductItem, "images">) =>
  item.images.filter(productPhotoUrl);

/**
 * The one-line listing details and exact link for a purchase draft, or nothing for an ordered,
 * sold-out or unlinked item.
 */
export function productListingTarget(
  item: Pick<
    ProductItem,
    "title" | "variant" | "price" | "href" | "orderHref" | "inStock" | "isHotel"
  >,
) {
  const url = productLinkHref(item.href);
  const title = flatProductText(item.title);
  if (item.orderHref || item.inStock === false || !url || !title) return undefined;
  // A stored link can hold spaces and line breaks the browser drops when it opens it.
  return {
    title,
    variant: flatProductText(item.variant),
    price: flatProductText(item.price),
    url: new URL(url).href,
  };
}

/** Hotels continue in chat individually and cannot enter a shopping cart. */
export function productBuyTarget(item: Parameters<typeof productListingTarget>[0]) {
  return item.isHotel ? undefined : productListingTarget(item);
}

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
export function productRestockCard(
  item: Pick<ProductItem, "inStock" | "badge" | "href" | "isHotel">,
) {
  const soldOut = !item.isHotel && item.inStock === false;
  return {
    soldOut,
    outOfStockBadge: soldOut && !item.badge,
    watchUrl: soldOut ? restockWatchUrl(item.href) : undefined,
  };
}
