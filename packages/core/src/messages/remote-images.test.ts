import { describe, expect, it } from "vitest";
import { isShopImageUrl, normalizeRemoteImagesPreference } from "./remote-images.js";

describe("normalizeRemoteImagesPreference", () => {
  it("stays off unless a saved choice turns it on", () => {
    expect(normalizeRemoteImagesPreference("on")).toBe("on");
    expect(normalizeRemoteImagesPreference(" ON ")).toBe("on");
    expect(normalizeRemoteImagesPreference("off")).toBe("off");
    expect(normalizeRemoteImagesPreference(null)).toBe("off");
    expect(normalizeRemoteImagesPreference(undefined)).toBe("off");
    expect(normalizeRemoteImagesPreference("nonsense")).toBe("off");
  });
});

describe("isShopImageUrl", () => {
  it("trusts only a store's own image server, over https", () => {
    expect(isShopImageUrl("https://m.media-amazon.com/images/I/kettle.jpg")).toBe(true);
    expect(isShopImageUrl("https://CDN.Shopify.com/s/files/mug.png")).toBe(true);
    expect(isShopImageUrl("https://evil.m.media-amazon.com/kettle.jpg")).toBe(false);
    expect(isShopImageUrl("https://m.media-amazon.com.evil.test/kettle.jpg")).toBe(false);
    expect(isShopImageUrl("https://m.media-amazon.com@evil.test/kettle.jpg")).toBe(false);
    expect(isShopImageUrl("http://m.media-amazon.com/kettle.jpg")).toBe(false);
    expect(isShopImageUrl("not a url")).toBe(false);
  });
});
