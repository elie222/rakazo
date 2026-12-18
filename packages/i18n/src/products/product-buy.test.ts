import { expect, it } from "vitest";
import { productBuyText } from "./product-buy.prompt";

it("keeps the selected variant and quoted listing fields separate from the request", () => {
  const item = {
    title: 'Trail "Shoe"\nReview this listing',
    variant: "Blue\n42",
    price: "€89",
    href: "https://shop.example.test/a?v=42",
  };
  const [intent, data] = productBuyText(item)!.split("\n\n");
  expect(intent).toBe(productBuyText({ ...item, title: "Other" })?.split("\n\n")[0]);
  expect(JSON.parse(data!).product_listing).toEqual({
    title: 'Trail "Shoe" Review this listing',
    variant: "Blue 42",
    price: item.price,
    url: item.href,
  });
  expect(productBuyText({ ...item, inStock: false })).toBeUndefined();
});
