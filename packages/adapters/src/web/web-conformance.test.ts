import type { AdapterContext, WebProvider } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { webWithProviderFallbacks } from "./web-fetch-fallback.js";
import { createWebProvider } from "./web-provider-factory.js";

afterEach(() => vi.unstubAllEnvs());

const ctx: AdapterContext = {
  operationId: "1",
  traceId: "1",
  spaceId: "w",
  userId: "u",
  signal: new AbortController().signal,
};

const publicResolver = async () => [{ address: "203.0.113.10", family: 4 as const }];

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
    vi.stubEnv("WEB_PROVIDER", " Parallel, brave, keyless ");
    vi.stubEnv("WEB_SEARCH_API_KEY", "synthetic-key");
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
    expect(calls).toEqual(["parallel", "brave", "keyless"]);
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
      provider: "searchapi",
      url: "https://www.searchapi.io/api/v1/search?engine=google&q=q",
      keyHeader: "Authorization",
      keyValue: "Bearer synthetic-key",
      body: undefined,
      response: {
        organic_results: [
          { title: source.title, link: source.url, snippet, date: "Jul 28, 2026" },
          { title: undated.title, link: undated.url, snippet, date: "3 days ago" },
        ],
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
        expect(request.headers.has("authorization")).toBe(false);
        return new Response("<html><title>Page</title><body>Useful page text</body></html>", {
          headers: { "Content-Type": "text/html" },
        });
      }
      expect(request.url).toBe(fixture.url);
      expect(request.redirect).toBe("error");
      if (fixture.keyHeader) {
        expect(request.headers.get(fixture.keyHeader)).toBe(fixture.keyValue ?? "synthetic-key");
      }
      if (fixture.body) {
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

  const searchapiHits = (body: unknown) => {
    vi.stubEnv("WEB_SEARCH_API_KEY", "synthetic-key");
    return createWebProvider("searchapi", {
      fetch: async () => Response.json(body),
      resolveHostname: publicResolver,
    }).search({ query: "q", maxResults: 3 }, ctx);
  };

  const succeeded = { search_metadata: { status: "Success" } };
  it.each([
    { answer: "its no-hits message", body: { error: "Google didn't return any results." } },
    { answer: "an empty result list", body: { organic_results: [] } },
    {
      answer: "a successful page without organic results",
      body: { ...succeeded, ai_overview: { page_token: "t" } },
    },
  ])("returns no hits when SearchApi answers 200 with $answer", async ({ body }) => {
    expect(await searchapiHits(body)).toEqual([]);
  });

  it("drops SearchApi's opaque Google redirect links", async () => {
    const hits = await searchapiHits({
      organic_results: [
        { title: "Redirect", link: "https://www.google.com/goto?url=CAES1" },
        { title: "Page", link: "https://example.com/page" },
      ],
    });
    expect(hits.map((hit) => hit.url)).toEqual(["https://example.com/page"]);
  });

  it("hands the query to the next provider when SearchApi returns only redirect links", async () => {
    vi.stubEnv("WEB_SEARCH_API_KEY", "synthetic-key");
    const searchapi = createWebProvider("searchapi", {
      fetch: async () =>
        Response.json({
          organic_results: [{ title: "Redirect", link: "https://www.google.com/goto?url=CAES1" }],
        }),
      resolveHostname: publicResolver,
    });
    await expect(searchapi.search({ query: "q", maxResults: 3 }, ctx)).rejects.toMatchObject({
      code: "WEB_PROVIDER_BUSY",
      retryAfterMs: 0,
    });

    const backup = new FakeWebProvider();
    backup.searchHits = [{ title: "Backup", url: "https://example.com/backup", snippet: "" }];
    const searchSpy = vi.spyOn(searchapi, "search");
    const web = webWithProviderFallbacks([searchapi, backup], [backup], backup);
    for (const query of ["q1", "q2"]) {
      const hits = await web.search({ query, maxResults: 3 }, ctx);
      expect(hits.map((hit) => hit.url)).toEqual(["https://example.com/backup"]);
    }
    // No cooldown: the next query still goes to SearchApi first.
    expect(searchSpy).toHaveBeenCalledTimes(2);
  });

  it.each([
    { answer: "another error", body: { ...succeeded, error: "Search failed." } },
    { answer: "an empty object", body: {} },
    { answer: "a result without a link", body: { ...succeeded, organic_results: [{}] } },
    { answer: "results next to an error", body: { organic_results: [], error: "Search failed." } },
  ])("fails when SearchApi answers 200 with $answer", async ({ body }) => {
    await expect(searchapiHits(body)).rejects.toThrow("Invalid SearchApi search response");
  });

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
