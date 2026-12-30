import { describe, expect, it } from "vitest";
import { collectReplySources, sanitizeSourceUrl } from "./reply-sources.js";

describe("sanitizeSourceUrl", () => {
  it("strips fragments and sensitive query parameters while preserving public URLs", () => {
    expect(sanitizeSourceUrl("https://docs.example.com/guide?page=2&token=secret#section")).toBe(
      "https://docs.example.com/guide?page=2",
    );
  });

  it("rejects non-http(s), credentialed, and private/loopback hosts", () => {
    expect(sanitizeSourceUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeSourceUrl("https://user:pass@example.com/doc")).toBeNull();
    expect(sanitizeSourceUrl("http://localhost:3000/status")).toBeNull();
    expect(sanitizeSourceUrl("http://192.168.1.10/admin")).toBeNull();
    expect(sanitizeSourceUrl("http://10.0.0.5/internal")).toBeNull();
  });
});

describe("collectReplySources", () => {
  it("deduplicates, marks cited sources, orders cited first, and respects the cap", () => {
    const sources = collectReplySources({
      fetched: [
        { url: "https://a.example.com/first", title: "First" },
        { url: "https://b.example.com/second/?api_key=abc", snippet: "Helpful snippet" },
        { url: "https://b.example.com/second/", title: "Second" },
        { url: "http://127.0.0.1/private", title: "Hidden" },
      ],
      replyText: "See https://b.example.com/second for details.",
      maxSources: 2,
    });

    expect(sources).toEqual([
      {
        url: "https://b.example.com/second/",
        host: "b.example.com",
        title: "Second",
        snippet: "Helpful snippet",
        cited: true,
      },
      {
        url: "https://a.example.com/first",
        host: "a.example.com",
        title: "First",
        cited: false,
      },
    ]);
  });
});
