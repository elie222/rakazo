import { ProductsBlock } from "@rakazo/contracts";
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
