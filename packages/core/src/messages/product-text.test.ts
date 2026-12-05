import { describe, expect, it } from "vitest";
import {
  productLinkHref,
  productPhotos,
  productRestockCard,
  productStoreName,
  productTextLines,
  restockWatchUrl,
} from "./product-text.js";

describe("productTextLines", () => {
  it("names a sold-out item's variant and says it is out of stock", () => {
    const item = { title: "Boots", images: ["https://images.example.test/a.png"] };
    expect(
      productTextLines({
        kind: "products",
        items: [
          { ...item, variant: "Size\n42", price: "$80", inStock: false, store: "Shop" },
          { ...item, inStock: false },
          { ...item, price: "$80", inStock: true },
        ],
      }),
    ).toEqual(["Boots (Size 42): $80, out of stock (Shop)", "Boots: out of stock", "Boots: $80"]);
  });
});

describe("productStoreName", () => {
  it("names the store as given, else the link's host without www", () => {
    expect(productStoreName({ store: "Trail Supply", href: "https://shop.example.test/a" })).toBe(
      "Trail Supply",
    );
    expect(productStoreName({ href: "https://www.brew.example.test/paper" })).toBe(
      "brew.example.test",
    );
    expect(productStoreName({ store: "", href: "https://shop.example.test/a" })).toBe(
      "shop.example.test",
    );
  });

  it("names nothing for a missing or unreadable link", () => {
    expect(productStoreName({})).toBeUndefined();
    expect(productStoreName({ href: "https://[bad" })).toBeUndefined();
    expect(productStoreName({ href: "not a link" })).toBeUndefined();
  });
});

describe("productLinkHref", () => {
  it("keeps a credential-free HTTPS link", () => {
    expect(productLinkHref("https://shop.example.test/a?b=1")).toBe(
      "https://shop.example.test/a?b=1",
    );
  });

  it("drops any other destination, as a stored or imported card may hold one", () => {
    for (const href of [
      undefined,
      "",
      "javascript:alert(1)",
      "http://shop.example.test/a",
      "ftp://shop.example.test/a",
      "https://user:pass@shop.example.test/a",
      "not a link",
    ])
      expect(productLinkHref(href)).toBeUndefined();
  });
});

describe("productPhotos", () => {
  it("keeps only the https photos a stored block holds", () => {
    expect(
      productPhotos({
        images: [
          "http://images.example.test/a.png",
          "data:image/png;base64,AAAA",
          "https://images.example.test/b.png",
        ],
      }),
    ).toEqual(["https://images.example.test/b.png"]);
  });
});

describe("productRestockCard", () => {
  const href = "https://shop.example.test/a";
  it("marks a sold-out item and the watch it can offer", () => {
    expect(productRestockCard({ inStock: false, href })).toEqual({
      soldOut: true,
      outOfStockBadge: true,
      watchUrl: href,
    });
  });

  it("keeps the bot's own badge and offers no watch for an item in stock", () => {
    expect(productRestockCard({ inStock: false, badge: "Popular", href }).outOfStockBadge).toBe(
      false,
    );
    expect(productRestockCard({ href })).toEqual({
      soldOut: false,
      outOfStockBadge: false,
      watchUrl: undefined,
    });
  });
});

describe("restockWatchUrl", () => {
  it("keeps an HTTPS page and drops its fragment", () => {
    expect(restockWatchUrl("https://shop.example.test/a?b=1#reviews")).toBe(
      "https://shop.example.test/a?b=1",
    );
  });

  it("refuses an address a restock watch cannot check", () => {
    for (const href of [
      undefined,
      "http://shop.example.test/a",
      "https://user:pass@shop.example.test/a",
      "https://shop.example.test:8443/a",
      `https://shop.example.test/${"a".repeat(2_000)}`,
      "not a link",
    ])
      expect(restockWatchUrl(href)).toBeUndefined();
  });
});
