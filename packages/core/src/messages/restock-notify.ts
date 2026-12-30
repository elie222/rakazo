import type { ProductItem } from "@rakazo/contracts";
import { restockWatchUrl } from "./product-card.js";
import { flatProductText } from "./product-text.js";

/**
 * The sold-out item a member's composer offers to watch, as one-line text and an address a watch
 * can check, or nothing without such an address. Each client words the request in its language.
 */
export function restockNotifyTarget(
  item: Pick<ProductItem, "title" | "href" | "variant">,
): { title: string; variant?: string; url: string } | undefined {
  const url = restockWatchUrl(item.href);
  const title = flatProductText(item.title);
  if (!url || !title) return undefined;
  const variant = flatProductText(item.variant);
  return { title, url, ...(variant ? { variant } : {}) };
}
