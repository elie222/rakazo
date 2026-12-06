import { t } from "@lingui/core/macro";
import type { ProductItem } from "@rakazo/contracts";
import { productBuyTarget } from "@rakazo/core";

/**
 * What a member's composer offers to send to buy an item, naming the price and link the card
 * shows, or nothing for an item it cannot offer.
 */
export function productBuyText(
  item: Pick<ProductItem, "title" | "price" | "href" | "orderHref">,
): string | undefined {
  const target = productBuyTarget(item);
  if (!target) return undefined;
  const { title, price, url } = target;
  return price ? t`Buy "${title}" for ${price}: ${url}` : t`Buy "${title}": ${url}`;
}
