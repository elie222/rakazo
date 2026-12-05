import type { ProductItem } from "@rakazo/contracts";
import { ProductsBlock } from "@rakazo/contracts";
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

/** A products block as plain lines (title, price, store, link), one per item, for text-only readers. */
export function productTextLines(block: unknown, { links = true } = {}): string[] {
  const parsed = ProductsBlock.safeParse(block);
  if (!parsed.success) return [];
  return parsed.data.items.flatMap((item) => {
    const title = flatProductText(item.title);
    if (!title) return [];
    const price = flatProductText(item.price);
    const store = flatProductText(item.store);
    const href = links ? flatProductText(item.href) : undefined;
    return [
      `${title}${price ? `: ${price}` : ""}${store ? ` (${store})` : ""}${href ? ` (${href})` : ""}`,
    ];
  });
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

/**
 * The address a restock watch may check for an item: HTTPS with no credentials or port, the
 * fragment dropped since a server never sees it. Matches the restock watch's URL rule.
 */
export function restockWatchUrl(href: string | undefined): string | undefined {
  if (!href || href.length > 2_000) return undefined;
  try {
    const url = new URL(href);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
    url.hash = "";
    return url.href;
  } catch {
    return undefined;
  }
}

/** What a member's composer offers to send to watch a sold-out item, or nothing without a link. */
export function restockNotifyPrompt(
  item: Pick<ProductItem, "title" | "href" | "variant">,
): string | undefined {
  const url = restockWatchUrl(item.href);
  const title = flatProductText(item.title);
  if (!url || !title) return undefined;
  const variant = flatProductText(item.variant);
  return `Notify me when "${title}"${variant ? ` (${variant})` : ""} is back in stock: ${url}`;
}
