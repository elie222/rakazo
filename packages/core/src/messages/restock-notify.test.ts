import { describe, expect, it } from "vitest";
import { restockNotifyTarget } from "./restock-notify.js";

describe("restockNotifyTarget", () => {
  it("names the item on one line with its variant and a watchable address", () => {
    const item = { title: "Trail\nShoe", href: "https://shop.example.test/a#top" };
    expect(restockNotifyTarget(item)).toEqual({
      title: "Trail Shoe",
      url: "https://shop.example.test/a",
    });
    expect(restockNotifyTarget({ ...item, variant: "42" })).toEqual({
      title: "Trail Shoe",
      variant: "42",
      url: "https://shop.example.test/a",
    });
  });

  it("offers nothing without an address it can watch", () => {
    expect(
      restockNotifyTarget({ title: "Shoe", href: "http://shop.example.test/a" }),
    ).toBeUndefined();
  });
});
