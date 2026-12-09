import { describe, expect, it } from "vitest";
import {
  productBuyTarget,
  productLinkHref,
  productPhotos,
  productStoreName,
  productTextLines,
} from "./product-text.js";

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

  it("offers nothing for an ordered item or one without an https link", () => {
    expect(
      productBuyTarget({ ...item, orderHref: "https://shop.example.test/orders/7" }),
    ).toBeUndefined();
    expect(productBuyTarget({ ...item, href: "http://shop.example.test/a" })).toBeUndefined();
    expect(productBuyTarget({ title: "Shoe" })).toBeUndefined();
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
