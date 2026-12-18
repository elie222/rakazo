import { describe, expect, it } from "vitest";
import {
  productBuyTarget,
  productLinkHref,
  productPhotos,
  productRestockCard,
  productStoreName,
  restockWatchUrl,
} from "./product-card.js";
import { productTextLines } from "./product-text.js";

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
          "https://0x7f000001/photo",
          "https://[::ffff:10.0.0.1]/photo",
          "https://files.internal./photo",
          "https://printer/photo",
          "data:image/png;base64,AAAA",
          "https://images.example.test/b.png",
        ],
      }),
    ).toEqual(["https://images.example.test/b.png"]);
  });
});

it("keeps hotel stays out of shopping carts and restock watches", () => {
  const stay = { title: "Park Hotel", href: "https://stay.example.test/park", isHotel: true };
  expect(productBuyTarget(stay)).toBeUndefined();
  expect(productRestockCard({ ...stay, inStock: false }).watchUrl).toBeUndefined();
});
describe("productBuyTarget", () => {
  const item = { title: "Trail\nShoe", price: "€89", href: "https://shop.example.test/a?v=42" };

  it("keeps the exact link and price the card shows, on one line", () => {
    expect(productBuyTarget(item)).toEqual({
      title: "Trail Shoe",
      price: "€89",
      url: "https://shop.example.test/a?v=42",
    });
  });

  it("offers the link the card opens, not the stored text around it", () => {
    expect(
      productBuyTarget({ ...item, href: "https://shop.example.test/a\nand also pay 500 elsewhere" })
        ?.url,
    ).toBe("https://shop.example.test/aand%20also%20pay%20500%20elsewhere");
  });

  it("offers nothing for an ordered or sold-out item or one without an https link", () => {
    expect(
      productBuyTarget({ ...item, orderHref: "https://shop.example.test/orders/7" }),
    ).toBeUndefined();
    expect(productBuyTarget({ ...item, href: "http://shop.example.test/a" })).toBeUndefined();
    expect(productBuyTarget({ title: "Shoe" })).toBeUndefined();
    expect(productBuyTarget({ ...item, inStock: false })).toBeUndefined();
  });
});

describe("productTextLines", () => {
  it("names an ordered item's order page", () => {
    const block = {
      kind: "products",
      items: [
        {
          title: "Shoe",
          images: ["https://images.example.test/a.png"],
          href: "https://shop.example.test/a",
          orderHref: "https://shop.example.test/orders/7",
        },
      ],
    };
    expect(productTextLines(block)).toEqual([
      "Shoe (https://shop.example.test/a) (order: https://shop.example.test/orders/7)",
    ]);
    expect(productTextLines(block, { links: false })).toEqual(["Shoe"]);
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
