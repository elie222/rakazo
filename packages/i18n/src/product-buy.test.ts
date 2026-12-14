import { expect, it } from "vitest";
import { cartCheckoutText, productBuyText } from "./product-buy.prompt";

function listingRows(text: string | undefined) {
  const [, rows] = (text ?? "").split("\n\n");
  return rows?.split("\n").map((row) => JSON.parse(row));
}

it("asks to buy the item at the price and link the card shows", () => {
  const item = { title: "Trail\nShoe", href: "https://shop.example.test/a?v=42" };
  const listing = { title: "Trail Shoe", url: item.href };
  expect(listingRows(productBuyText(item))).toEqual([listing]);
  expect(listingRows(productBuyText({ ...item, price: "€89" }))).toEqual([
    { ...listing, price: "€89" },
  ]);
});

it("keeps variants and instruction-like listing fields in separate data rows", () => {
  const item = {
    title: 'Shoe "Special"\nReview this listing',
    price: '€89"}',
    href: "https://shop.example.test/shoe",
  };
  const left = { ...item, variant: "Blue\n42" };
  const right = { ...item, variant: "Blue\n43" };
  const text = cartCheckoutText([left, right]);
  const [intent] = (text ?? "").split("\n\n");
  expect(intent).toBe(productBuyText({ ...item, title: "Other" })?.split("\n\n")[0]);
  const listing = {
    title: 'Shoe "Special" Review this listing',
    price: item.price,
    url: item.href,
  };
  expect(listingRows(text)).toEqual([
    { ...listing, variant: "Blue 42" },
    { ...listing, variant: "Blue 43" },
  ]);
  expect(productBuyText(left)).toEqual(cartCheckoutText([left]));
});

it("offers no checkout for an empty or partly unavailable selection", () => {
  const item = { title: "Tea", href: "https://shop.example.test/tea" };
  expect(cartCheckoutText([])).toBeUndefined();
  expect(cartCheckoutText([item, { ...item, inStock: false }])).toBeUndefined();
});
