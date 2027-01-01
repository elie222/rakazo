import { once } from "node:events";
import type { AdapterContext, WebProvider } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeWebProvider } from "../providers/web/fake/fake-web.js";
import { KeenableWebProvider } from "../providers/web/keenable/keenable-web.js";
import { keenableMcpFixture } from "../providers/web/keenable/keenable-web.test-support.js";
import {
  KeylessHttpWebProvider,
  parseDuckDuckGoResults,
} from "../providers/web/keyless-http/keyless-http-web.js";
import { ParallelWebProvider } from "../providers/web/parallel/parallel-web.js";
import { parallelMcpFixture } from "../providers/web/parallel/parallel-web.test-support.js";

import { webWithJsonSearch } from "./json-web-search.js";
import { createWebProvider } from "./web-provider-factory.js";
import { webSearchFromTool } from "./web-tools.js";

afterEach(() => vi.unstubAllEnvs());

const ctx: AdapterContext = {
  operationId: "1",
  traceId: "1",
  spaceId: "w",
  userId: "u",
  signal: new AbortController().signal,
};

const publicResolver = async () => [{ address: "203.0.113.10", family: 4 as const }];

describe("standalone JSON search", () => {
  const endpoint = "https://search.example.test/v1/alpha/search";
  beforeEach(() => {
    vi.stubEnv("WEB_PROVIDER", "json");
    vi.stubEnv("WEB_SEARCH_URL", endpoint);
    vi.stubEnv("WEB_SEARCH_API_KEY", "synthetic-search-key");
    vi.stubEnv("WEB_SEARCH_COST_USD", "0.003");
  });

  it("sends only the query, filters before limiting and charges once for a valid answer", async () => {
    const url = "https://example.test/";
    const report = vi.fn();
    const web = createWebProvider(undefined, {
      resolveHostname: publicResolver,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.url === url) {
          expect(request.headers.has("authorization")).toBe(false);
          return new Response("Readable text", { headers: { "content-type": "text/plain" } });
        }
        expect(request.url).toBe(endpoint);
        expect(request.method).toBe("POST");
        expect(request.redirect).toBe("error");
        expect(request.headers.get("authorization")).toBe("Bearer synthetic-search-key");
        expect(request.headers.get("content-type")).toBe("application/json");
        expect(await request.json()).toEqual({ query: "demo" });
        return Response.json({
          results: [{ url: "http://127.0.0.1" }, { url }, { url: "https://other.example.test" }],
        });
      },
    });
    expect(web.describe().capabilities).toMatchObject({ keyless: false, searchCostUsd: 0.003 });
    expect(await webSearchFromTool(web, ctx, { query: " demo ", maxResults: 1 }, report)).toEqual({
      results: [{ url, title: url, snippet: "" }],
    });
    await web.fetch({ url }, ctx);
    expect(report.mock.calls).toEqual([[0.003]]);
  });

  it.each([{}, { results: null }, { results: [{}] }, { results: [{ url: "bad" }] }])(
    "refuses malformed answers without billing or sending the query to a backup (%j)",
    async (response) => {
      const report = vi.fn();
      const web = createWebProvider("json,fake", {
        resolveHostname: publicResolver,
        fetch: async () => Response.json(response),
      });
      await expect(web.search({ query: "q", reportCostUsd: report }, ctx)).rejects.toThrow(
        "Invalid JSON search response",
      );
      expect(report).not.toHaveBeenCalled();
    },
  );

  it("charges nothing and keeps the key off the free backup after rate limiting", async () => {
    const report = vi.fn();
    const web = createWebProvider("json,keyless", {
      resolveHostname: publicResolver,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.url === endpoint) return new Response(null, { status: 429 });
        expect(request.headers.has("authorization")).toBe(false);
        return new Response(
          '<div class="result"><a class="result__a" href="https://example.test/">Fallback</a></div>',
        );
      },
    });
    expect(await web.search({ query: "q", reportCostUsd: report }, ctx)).toMatchObject([
      { title: "Fallback" },
    ]);
    expect(report).not.toHaveBeenCalled();
  });

  it("distinguishes an explicitly free search from a missing or invalid cost", async () => {
    for (const cost of [undefined, "", "-1", "NaN", "1e999", "0x10"]) {
      vi.stubEnv("WEB_SEARCH_COST_USD", cost);
      expect(() => createWebProvider()).toThrow("WEB_SEARCH_COST_USD");
    }
    vi.stubEnv("WEB_SEARCH_COST_USD", "0");
    const web = createWebProvider(undefined, {
      resolveHostname: publicResolver,
      fetch: async () => Response.json({ results: [] }),
    });
    expect(web.describe().capabilities.searchCostUsd).toBeUndefined();
    const report = vi.fn();
    expect(await web.search({ query: "q", reportCostUsd: report }, ctx)).toEqual([]);
    expect(report).not.toHaveBeenCalled();
  });

  it("refuses a shared endpoint, a shared key and requests without the search key", async () => {
    expect(() => createWebProvider("json,searxng")).toThrow("WEB_SEARCH_URL");
    expect(() => createWebProvider("brave,json")).toThrow("WEB_SEARCH_API_KEY");
    vi.stubEnv("WEB_SEARCH_API_KEY", undefined);
    const fetch = vi.fn();
    const web = createWebProvider(undefined, { fetch, resolveHostname: publicResolver });
    await expect(web.search({ query: "q" }, ctx)).rejects.toThrow("WEB_SEARCH_API_KEY");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps the query and key off insecure or private destinations", async () => {
    const fetch = vi.fn();
    const web = createWebProvider(undefined, {
      fetch,
      resolveHostname: async () => [{ address: "10.0.0.1", family: 4 }],
    });
    for (const url of [
      undefined,
      "http://search.test",
      "https://user@search.test",
      `${endpoint}?q=1`,
      `${endpoint}#x`,
    ]) {
      vi.stubEnv("WEB_SEARCH_URL", url);
      await expect(web.search({ query: "q" }, ctx)).rejects.toThrow("WEB_SEARCH_URL");
    }
    vi.stubEnv("WEB_SEARCH_URL", endpoint);
    await expect(web.search({ query: "q" }, ctx)).rejects.toThrow("private");
    expect(fetch).not.toHaveBeenCalled();
  });
});

/**
 * Offline conformance: every WebProvider must advertise search+fetch and honor
 * the request shape. Callers inject fetch/backends so this stays offline.
 */
async function assertWebConformance(provider: WebProvider) {
  const desc = provider.describe();
  expect(desc.capabilities.search).toBe(true);
  expect(desc.capabilities.fetch).toBe(true);
  expect(desc.capabilities.readability).toBe(true);
  expect(desc.contractVersion).toBe("1");

  const hits = await provider.search({ query: "q", maxResults: 3 }, ctx);
  expect(hits.length).toBeGreaterThan(0);
  expect(hits[0]?.url).toMatch(/^https?:\/\//);

  const page = await provider.fetch({ url: hits[0]!.url, maxChars: 500 }, ctx);
  expect(page.title).toBeTruthy();
  expect(page.text.length).toBeGreaterThan(0);
}

describe("web provider conformance", () => {
  it("holds for Parallel through the real MCP transport (offline)", async () => {
    await assertWebConformance(new ParallelWebProvider(parallelMcpFixture().network));
  });
  it("holds for Keenable through the real MCP transport (offline)", async () => {
    await assertWebConformance(new KeenableWebProvider(keenableMcpFixture().network));
  });

  it("tries configured search providers in order when they return temporary errors", async () => {
    vi.stubEnv("WEB_PROVIDER", " Parallel, brave, serpapi, keyless ");
    vi.stubEnv("WEB_SEARCH_API_KEY", "synthetic-key");
    vi.stubEnv("SERPAPI_API_KEY", "synthetic-serpapi-key");
    const calls: string[] = [];
    const peer = parallelMcpFixture({
      call: async () => {
        calls.push("parallel");
        return new Response(null, { status: 429 });
      },
    });
    const provider = createWebProvider(undefined, {
      ...peer.network,
      fetch: async (input, init) => {
        const url = new URL(new Request(input, init).url);
        if (url.hostname === "api.search.brave.com") {
          calls.push("brave");
          return new Response(null, { status: 408 });
        }
        if (url.hostname === "serpapi.com") {
          calls.push("serpapi");
          return new Response(null, { status: 429 });
        }
        if (url.hostname === "html.duckduckgo.com") {
          calls.push("keyless");
          return new Response(
            '<div class="result"><a class="result__a" href="https://example.test/page">Fallback</a></div>',
          );
        }
        return peer.fetch(input, init);
      },
    });

    expect(await provider.search({ query: "q" }, ctx)).toEqual([
      { url: "https://example.test/page", title: "Fallback", snippet: "" },
    ]);
    expect(peer.calls.map((call) => call.name)).toEqual(["web_search"]);
    expect(calls).toEqual(["parallel", "brave", "serpapi", "keyless"]);
  });

  it.each([
    { failed: [["google", "CAPTCHA"]], hits: ["https://example.test/page"] },
    { failed: [], hits: [] },
  ])("ends an empty SearXNG search only when no engine failed ($failed)", async (fixture) => {
    vi.stubEnv("WEB_SEARCH_URL", "http://searxng.test/search");
    const provider = createWebProvider("searxng, keyless", {
      resolveHostname: publicResolver,
      fetch: async (input, init) =>
        new URL(new Request(input, init).url).hostname === "searxng.test"
          ? Response.json({ results: [], unresponsive_engines: fixture.failed })
          : new Response(
              '<div class="result"><a class="result__a" href="https://example.test/page">Fallback</a></div>',
            ),
    });
    const hits = await provider.search({ query: "q" }, ctx);
    expect(hits.map((hit) => hit.url)).toEqual(fixture.hits);
  });

  it("rejects search providers that would share the same credential", () => {
    expect(() => createWebProvider("parallel, brave, exa")).toThrow("WEB_SEARCH_API_KEY");
  });

  const source = { url: "https://example.test/page", title: "Source" };
  const snippet = "Useful evidence";
  const published = "2026-07-28";
  const undated = { ...source, url: "https://example.test/undated" };
  it.each([
    {
      provider: "brave",
      url: "https://api.search.brave.com/res/v1/llm/context",
      keyHeader: "X-Subscription-Token",
      body: { q: "q", maximum_number_of_urls: 3 },
      response: {
        grounding: {
          generic: [
            { ...source, snippets: [snippet] },
            { ...undated, snippets: [snippet] },
          ],
        },
        sources: {
          [source.url]: { age: ["Tuesday, July 28, 2026", published, "10 days ago"] },
          [undated.url]: { age: null },
        },
      },
    },
    {
      provider: "exa",
      url: "https://api.exa.ai/search",
      keyHeader: "X-API-Key",
      body: { query: "q", type: "auto", numResults: 3, contents: { highlights: true } },
      response: {
        results: [
          { ...source, highlights: [snippet], publishedDate: `${published}T00:00:00.000Z` },
          { ...undated, highlights: [snippet], publishedDate: "2026-02-30T00:00:00.000Z" },
        ],
      },
    },
    {
      provider: "octen",
      url: "https://api.octen.ai/search",
      keyHeader: "X-API-Key",
      body: { query: "q", count: 3 },
      response: {
        code: 0,
        data: {
          results: [
            { ...source, highlight: snippet, time_published: `${published}T00:00:00Z` },
            { ...undated, highlight: snippet, time_published: "" },
          ],
        },
      },
    },
    {
      provider: "searxng",
      url: "http://searxng.test/search?q=q&format=json",
      keyHeader: undefined,
      body: undefined,
      response: {
        results: [
          { ...source, content: snippet, publishedDate: `${published}T00:00:00` },
          { ...undated, content: snippet, publishedDate: null },
        ],
      },
    },
  ])("holds for $provider with local page reading (offline)", async (fixture) => {
    vi.stubEnv("WEB_SEARCH_API_KEY", "synthetic-key");
    vi.stubEnv("WEB_SEARCH_URL", "http://searxng.test/search");
    const fetchMock: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url === source.url) {
        expect(request.headers.has("x-subscription-token")).toBe(false);
        expect(request.headers.has("x-api-key")).toBe(false);
        return new Response("<html><title>Page</title><body>Useful page text</body></html>", {
          headers: { "Content-Type": "text/html" },
        });
      }
      expect(request.url).toBe(fixture.url);
      expect(request.redirect).toBe("error");
      if (fixture.keyHeader) {
        expect(request.headers.get(fixture.keyHeader)).toBe("synthetic-key");
        expect(await request.json()).toEqual(fixture.body);
      } else {
        expect(request.method).toBe("GET");
      }
      return Response.json(fixture.response);
    };
    const provider = createWebProvider(fixture.provider, {
      fetch: fetchMock,
      resolveHostname: publicResolver,
    });
    expect(provider.describe().id).toBe(fixture.provider);
    await assertWebConformance(provider);
    expect(await provider.search({ query: "q", maxResults: 3 }, ctx)).toEqual([
      { ...source, snippet, published },
      { ...undated, snippet },
    ]);
  });

  it("holds for SerpApi with local page reading (offline)", async () => {
    vi.stubEnv("WEB_PROVIDER", "serpapi");
    vi.stubEnv("SERPAPI_API_KEY", "synthetic +/key");
    vi.stubEnv("SERPAPI_ENGINE", undefined);
    const provider = createWebProvider(undefined, {
      resolveHostname: publicResolver,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (request.url === source.url) {
          expect(request.headers.has("authorization")).toBe(false);
          return new Response("<html><title>Page</title><body>Useful page text</body></html>", {
            headers: { "Content-Type": "text/html" },
          });
        }
        expect(`${url.origin}${url.pathname}`).toBe("https://serpapi.com/search");
        expect(request.method).toBe("GET");
        expect(request.redirect).toBe("error");
        expect(Object.fromEntries(url.searchParams)).toEqual({
          engine: "google",
          q: "q",
          num: "3",
          source: "rakazo",
          api_key: "synthetic +/key",
        });
        return Response.json({
          organic_results: [
            { link: source.url, title: source.title, snippet, date: `${published}T12:00:00Z` },
            { link: undated.url, title: undated.title, snippet, date: "2 days ago" },
            { link: "http://localhost/private", title: "Unsafe result" },
          ],
        });
      },
    });
    expect(provider.describe()).toMatchObject({ id: "serpapi", capabilities: { keyless: false } });
    await assertWebConformance(provider);
    expect(await provider.search({ query: "q", maxResults: 3 }, ctx)).toEqual([
      { ...source, snippet, published },
      { ...undated, snippet },
    ]);
  });

  const secret = "synthetic +/key";
  const encodedSecret = new URLSearchParams({ api_key: secret })
    .toString()
    .slice("api_key=".length);
  it.each([
    { status: 401, expected: { message: "Web search returned HTTP 401" } },
    {
      status: 429,
      expected: { code: "WEB_PROVIDER_BUSY", retryAfterMs: 2_000, message: /rate limited/ },
    },
  ])(
    "keeps SerpApi HTTP $status errors usable without exposing the key",
    async ({ status, expected }) => {
      vi.stubEnv("SERPAPI_API_KEY", secret);
      const provider = createWebProvider("serpapi", {
        fetch: async () =>
          Response.json(
            { error: `private values: ${secret} ${encodedSecret}` },
            { status, headers: { "Retry-After": "2" } },
          ),
      });
      const rejected = provider.search({ query: "q" }, ctx);
      await expect(rejected).rejects.toMatchObject(expected);
      await assertNoSerpApiKey(rejected);
    },
  );

  it.each(["fetch", "response body", "timeout"] as const)(
    "redacts credential-bearing SerpApi %s errors without retaining a cause",
    async (mode) => {
      vi.stubEnv("SERPAPI_API_KEY", secret);
      const provider = createWebProvider("serpapi", {
        searchTimeoutMs: mode === "timeout" ? 30 : 5000,
        fetch: async (input, init) => {
          const failure = new Error(`Request failed: ${String(input)}`, {
            cause: new Error(`private value: ${secret}`),
          });
          if (mode === "fetch") throw failure;
          if (mode === "timeout") {
            const signal = init!.signal!;
            if (!signal.aborted) await once(signal, "abort");
            throw failure;
          }
          return new Response(
            new ReadableStream({ start: (controller) => controller.error(failure) }),
          );
        },
      });
      const rejected = provider.search({ query: "q" }, ctx);
      if (mode === "timeout") {
        await expect(rejected).rejects.toMatchObject({ name: "TimeoutError" });
      } else {
        await expect(rejected).rejects.toThrow("Web search transport failed");
      }
      await assertNoSerpApiKey(rejected);
    },
  );

  async function assertNoSerpApiKey(rejected: Promise<unknown>) {
    const error = await rejected.catch((failure: unknown) => failure);
    if (!(error instanceof Error)) throw new Error("Expected a SerpApi search error");
    expect(error).not.toHaveProperty("cause");
    for (const text of [error.message, error.stack]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(encodedSecret);
    }
  }

  it("holds for fake (offline)", async () => {
    const fake = new FakeWebProvider();
    fake.searchHits = [{ title: "Hit", url: "https://example.test/page", snippet: "…" }];
    fake.fetchResult = {
      url: "https://example.test/page",
      title: "Hit",
      text: "body",
      truncated: false,
    };
    await assertWebConformance(fake);
  });

  it("holds for keyless HTTP with an injected backend (offline)", async () => {
    const searchEndpoint = "https://search.example.test/html/";
    const searchHtml = `
      <div class="result">
        <a class="result__a" href="https://example.test/a">Alpha</a>
        <div class="result__snippet">Snippet</div>
      </div>`;
    const pageHtml = `<html><title>Page</title><body><p>Readable body text for conformance.</p></body></html>`;
    const fetchMock: typeof fetch = async (input) => {
      const href = String(input);
      if (href.startsWith(searchEndpoint)) {
        return new Response(searchHtml, { status: 200 });
      }
      return new Response(pageHtml, { status: 200, headers: { "content-type": "text/html" } });
    };
    const provider = new KeylessHttpWebProvider({
      fetch: fetchMock,
      resolveHostname: publicResolver,
      searchBackend: {
        id: "test-html",
        endpoint: searchEndpoint,
        parse: parseDuckDuckGoResults,
      },
    });
    await assertWebConformance(provider);
  });

  it("retries lazy json search loader after a transient load failure", async () => {
    let attempts = 0;
    const provider = webWithJsonSearch(
      { id: "test-json", keyless: false },
      new FakeWebProvider(),
      async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("loader failed");
        return async () => [{ url: "https://example.test/ok", title: "OK", snippet: "ok" }];
      },
    );

    await expect(provider.search({ query: "q" }, ctx)).rejects.toThrow("loader failed");
    await expect(provider.search({ query: "q" }, ctx)).resolves.toEqual([
      { url: "https://example.test/ok", title: "OK", snippet: "ok" },
    ]);
    expect(attempts).toBe(2);
  });
});
