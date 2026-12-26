import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serpApiSearch } from "./serpapi-web.js";

beforeEach(() => {
  vi.stubEnv("SERPAPI_API_KEY", "fixture-key");
  vi.stubEnv("SERPAPI_ENGINE", undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe("SerpApi web search", () => {
  it("forwards a non-default engine and keeps usable organic results", async () => {
    vi.stubEnv("SERPAPI_ENGINE", " search_index ");
    const request = vi.fn(async () => ({
      organic_results: [
        { title: "Missing link" },
        { title: "A result", link: "https://example.test/news", snippet: "Summary" },
      ],
    }));
    await expect(serpApiSearch("one + two & three", 2, request)).resolves.toEqual([
      {
        url: "https://example.test/news",
        title: "A result",
        snippet: "Summary",
        published: undefined,
      },
    ]);
    const expected = new URL(
      "https://serpapi.com/search?engine=search_index&q=one+%2B+two+%26+three&num=2&source=rakazo",
    );
    expected.searchParams.set("api_key", "fixture-key");
    expect(request).toHaveBeenCalledWith(expected);
  });

  it("maps both standalone articles and grouped Google News results", async () => {
    vi.stubEnv("SERPAPI_ENGINE", "google_news");
    const article = {
      title: "A headline",
      link: "https://example.test/first",
      iso_date: "2026-07-28T12:00:00Z",
    };
    const request = async () => ({
      news_results: [article, { stories: [{ ...article, link: "https://example.test/second" }] }],
    });
    const hits = await serpApiSearch("q", 2, request);
    expect(hits).toMatchObject([
      { url: "https://example.test/first", title: article.title, published: article.iso_date },
      { url: "https://example.test/second", title: article.title, published: article.iso_date },
    ]);
  });

  it.each([
    { organic_results: [] },
    {
      search_metadata: { status: "Success" },
      error: "Google hasn't returned any results for this query.",
    },
  ])("returns no hits for a successful empty response", async (response) => {
    await expect(serpApiSearch("q", 3, async () => response)).resolves.toEqual([]);
  });

  it("does not surface an application error body", async () => {
    await expect(
      serpApiSearch("q", 3, async () => ({ error: "Invalid API key: fixture-key" })),
    ).rejects.toThrow(/^SerpApi search failed$/);
  });

  it("drops the credential and cause when the adapter request rejects directly", async () => {
    const secret = "synthetic +/direct";
    vi.stubEnv("SERPAPI_API_KEY", secret);
    const rejected = serpApiSearch("q", 3, async (url) => {
      throw new Error(`Cannot reach ${String(url)} with ${secret}`, { cause: new Error(secret) });
    });
    await expect(rejected).rejects.toThrow(/^Web search transport failed$/);
    const error = await rejected.catch((failure: unknown) => failure);
    if (!(error instanceof Error)) throw new Error("Expected a SerpApi search error");
    expect(error).not.toHaveProperty("cause");
    expect(error.stack).not.toContain(secret);
    expect(error.stack).not.toContain(encodeURIComponent(secret));
    expect(error.stack).not.toContain("synthetic+%2B%2Fdirect");
  });

  it("fails without making a request if the key is missing", async () => {
    vi.stubEnv("SERPAPI_API_KEY", " ");
    const request = vi.fn();
    await expect(serpApiSearch("q", 3, request)).rejects.toThrow(
      "SerpApi web search needs SERPAPI_API_KEY",
    );
    expect(request).not.toHaveBeenCalled();
  });
});
