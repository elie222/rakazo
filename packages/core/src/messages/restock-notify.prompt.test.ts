import { describe, expect, it } from "vitest";
import { restockNotifyPrompt } from "./restock-notify.prompt.js";

describe("restockNotifyPrompt", () => {
  it("asks to watch the item, naming its variant when there is one", () => {
    const item = { title: "Trail\nShoe", href: "https://shop.example.test/a#top" };
    expect(restockNotifyPrompt(item)).toBe(
      'Notify me when "Trail Shoe" is back in stock: https://shop.example.test/a',
    );
    expect(restockNotifyPrompt({ ...item, variant: "42" })).toBe(
      'Notify me when "Trail Shoe" (42) is back in stock: https://shop.example.test/a',
    );
  });

  it("offers nothing without an address it can watch", () => {
    expect(
      restockNotifyPrompt({ title: "Shoe", href: "http://shop.example.test/a" }),
    ).toBeUndefined();
  });
});
