import { t } from "@lingui/core/macro";
import type { ProductItem } from "@rakazo/contracts";
import { restockNotifyTarget } from "@rakazo/core";

/** What a member's composer offers to send to watch a sold-out item, or nothing without a link. */
export function restockNotifyText(
  item: Pick<ProductItem, "title" | "href" | "variant">,
): string | undefined {
  const target = restockNotifyTarget(item);
  if (!target) return undefined;
  const { title, variant, url } = target;
  return variant
    ? t`Notify me when "${title}" (${variant}) is back in stock: ${url}`
    : t`Notify me when "${title}" is back in stock: ${url}`;
}
