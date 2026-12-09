import { expect, it } from "vitest";
import { productBuyText } from "./product-buy";

it("asks to buy the item at the price and link the card shows", () => {
  const item = { title: "Trail\nShoe", href: "https://shop.example.test/a?v=42" };
  expect(productBuyText(item)).toBe('Buy "Trail Shoe": https://shop.example.test/a?v=42');
  expect(productBuyText({ ...item, price: "€89" })).toBe(
    'Buy "Trail Shoe" for €89: https://shop.example.test/a?v=42',
  );
});
