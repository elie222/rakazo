import { afterEach, describe, expect, it } from "vitest";
import { tryParseUrl } from "./try-parse-url.js";

describe("tryParseUrl", () => {
  const originalCanParse = Object.getOwnPropertyDescriptor(URL, "canParse");

  afterEach(() => {
    if (originalCanParse) {
      Object.defineProperty(URL, "canParse", originalCanParse);
    }
  });

  it("parses valid absolute and relative URLs and returns undefined for invalid input", () => {
    expect(tryParseUrl("https://example.com/path")?.href).toBe("https://example.com/path");
    expect(tryParseUrl("/path", "https://example.com")?.href).toBe("https://example.com/path");
    expect(tryParseUrl("not-a-url")).toBeUndefined();
    expect(tryParseUrl("/path", "not-a-base")).toBeUndefined();
  });

  it("works when URL.canParse is undefined", () => {
    Object.defineProperty(URL, "canParse", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    expect(tryParseUrl("https://example.com/a")?.origin).toBe("https://example.com");
    expect(tryParseUrl("not-a-url")).toBeUndefined();
  });
});
