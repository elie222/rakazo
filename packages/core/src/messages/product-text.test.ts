import { describe, expect, it } from "vitest";
import {
  productLinkHref,
  productPhotos,
  productStoreName,
  restockNotifyPrompt,
  restockWatchUrl,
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
