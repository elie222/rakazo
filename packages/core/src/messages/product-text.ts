import type { MessageBlock, ProductItem } from "@rakazo/contracts";
import { ProductsBlock } from "@rakazo/contracts";
import { stripDirectionalControls } from "./text-safety.js";

export function messageProductItems(blocks: readonly MessageBlock[]): ProductItem[] {
  return blocks.flatMap((block) => (block.kind === "products" ? block.items : []));
}

/** Cart positions count every product in the message, including those in preceding blocks. */
export function productOffset(blocks: readonly MessageBlock[], blockIndex: number) {
  return messageProductItems(blocks.slice(0, blockIndex)).length;
}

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
 * A products block as plain lines (title, variant, price, stock, store, link, order link), one per
 * item, for text-only readers, so a sold-out item never reads as one to buy.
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
    const order = links ? flatProductText(item.orderHref) : undefined;
    return [
      `${title}${variant ? ` (${variant})` : ""}${details ? `: ${details}` : ""}${store ? ` (${store})` : ""}${href ? ` (${href})` : ""}${order ? ` (order: ${order})` : ""}`,
    ];
  });
}
