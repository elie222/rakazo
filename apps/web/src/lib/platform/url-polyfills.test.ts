import { describe, expect, it } from "vitest";
import { canParseUrl, installUrlPolyfills, parseUrl } from "./url-polyfills.js";

type Target = Parameters<typeof installUrlPolyfills>[0];

describe("canParseUrl and parseUrl", () => {
  it("accepts absolute URLs and relative URLs with a base", () => {
    expect(canParseUrl("https://example.com/path")).toBe(true);
    expect(parseUrl("https://example.com/path")?.origin).toBe("https://example.com");
    expect(canParseUrl("../other", "https://example.com/base/")).toBe(true);
    expect(parseUrl("../other", "https://example.com/base/")?.href).toBe(
      "https://example.com/other",
    );
  });

  it("returns false or null instead of throwing on invalid URLs or bases", () => {
    expect(canParseUrl("../relative")).toBe(false);
    expect(parseUrl("../relative")).toBeNull();
    expect(canParseUrl("http://")).toBe(false);
    expect(parseUrl("http://")).toBeNull();
    expect(canParseUrl("https://example.com", "not a base")).toBe(false);
    expect(parseUrl("https://example.com", "not a base")).toBeNull();
  });
});

describe("installUrlPolyfills", () => {
  it("fills missing static methods and leaves existing ones untouched", () => {
    const target: Target = {};
    installUrlPolyfills(target);
    expect(target.canParse?.("https://example.com")).toBe(true);
    expect(target.canParse?.("not a url")).toBe(false);
    expect(target.parse?.("https://example.com/a")?.pathname).toBe("/a");
    expect(target.parse?.("not a url")).toBeNull();

    const existingCanParse = () => true;
    const existingParse = () => new URL("https://existing.example");
    const preexisting: Target = { canParse: existingCanParse, parse: existingParse };
    installUrlPolyfills(preexisting);
    expect(preexisting.canParse).toBe(existingCanParse);
    expect(preexisting.parse).toBe(existingParse);
  });
});
