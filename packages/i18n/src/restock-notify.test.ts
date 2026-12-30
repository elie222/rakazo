import { expect, it } from "vitest";
import { restockNotifyText } from "./restock-notify";

const item = { title: "Trail\nShoe", href: "https://shop.example.test/a#top" };

it("asks to watch the item, naming its variant when there is one", () => {
  expect(restockNotifyText(item)).toBe(
    'Notify me when "Trail Shoe" is back in stock: https://shop.example.test/a',
  );
  expect(restockNotifyText({ ...item, variant: "42" })).toBe(
    'Notify me when "Trail Shoe" (42) is back in stock: https://shop.example.test/a',
  );
});

it("offers nothing without an address a watch can check", () => {
  expect(restockNotifyText({ title: "Shoe", href: "http://shop.example.test/a" })).toBeUndefined();
});
