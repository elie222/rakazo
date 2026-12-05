import type { ProductItem } from "@rakazo/contracts";
import { flatProductText, restockWatchUrl } from "./product-text.js";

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
