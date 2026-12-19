import type { AdapterContext } from "@rakazo/adapter-kit";
import { WebProviderBusyError } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebProvider, resolveWebProviderKind } from "../../../web/web-provider-factory.js";
import { webFetchFromTool, webSearchFromTool } from "../../../web/web-tools.js";
import { CleverSeeWebProvider } from "./cleversee-web.js";
import { cleverSeeHttpFixture } from "./cleversee-web.test-support.js";

const context: AdapterContext = {
  operationId: "operation",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  signal: new AbortController().signal,
};

beforeEach(() => {
  vi.stubEnv("WEB_PROVIDER", "");
  vi.stubEnv("CLEVERSEE_API_KEY", "");
  vi.stubEnv("CLEVERSEE_ENGINE_TYPE", "");
  vi.stubEnv("CLEVERSEE_READPAGE_MODE", "");
});

afterEach(() => vi.unstubAllEnvs());

describe("optional CleverSee web provider", () => {
  it("maps unified search results through WEB_PROVIDER=cleversee and the iqs alias", async () => {
    vi.stubEnv("CLEVERSEE_API_KEY", " synthetic-key ");
    vi.stubEnv("CLEVERSEE_ENGINE_TYPE", "");
    vi.stubEnv("CLEVERSEE_READPAGE_MODE", "");
    const peer = cleverSeeHttpFixture({ apiKey: "" });
    const provider = createWebProvider(resolveWebProviderKind({ WEB_PROVIDER: "cleversee" }), {
      fetch: peer.fetch,
      resolveHostname: peer.network.resolveHostname,
    });
    expect(provider.describe()).toMatchObject({
      id: "cleversee",
      contractVersion: "1",
      capabilities: {
        search: true,
        fetch: true,
        keyless: false,
        native: false,
        readability: true,
      },
    });
    expect(
      await webSearchFromTool(provider, context, { query: "current question", maxResults: 3 }),
    ).toEqual({
      results: [{ title: "Source", url: "https://example.test/page", snippet: "Useful evidence" }],
    });
    expect(peer.calls).toHaveLength(1);
    expect(peer.calls[0]).toMatchObject({
      url: "https://cloud-iqs.aliyuncs.com/search/unified",
      method: "POST",
      body: {
        query: "current question",
        engineType: "CNLiteBasic",
        contents: {
          mainText: false,
          markdownText: false,
          summary: false,
          rerankScore: true,
        },
        advancedParams: {
          numResults: "3",
        },
      },
    });
    expect(peer.calls[0]!.headers.get("authorization")).toBe("Bearer synthetic-key");
    expect(peer.calls[0]!.headers.get("content-type")).toBe("application/json");
    expect(peer.calls[0]!.headers.get("user-agent")).toBe(
      "Rakazo/0.1 (+https://github.com/elie222/rakazo; web tools)",
    );

    const aliasProvider = createWebProvider(resolveWebProviderKind({ WEB_PROVIDER: "iqs" }), {
      fetch: peer.fetch,
      resolveHostname: peer.network.resolveHostname,
    });
    expect(aliasProvider.describe().id).toBe("cleversee");
    expect(createWebProvider().describe().id).toBe("keyless-http");
  });

  it("fails clearly without making network or DNS calls when CLEVERSEE_API_KEY is missing", async () => {
    vi.stubEnv("CLEVERSEE_API_KEY", "");
    const peer = cleverSeeHttpFixture({ apiKey: "" });
    const resolveHostname = vi.fn(peer.network.resolveHostname!);
    const provider = new CleverSeeWebProvider({
      fetch: peer.fetch,
      resolveHostname,
    });
    expect(await webSearchFromTool(provider, context, { query: "q" })).toEqual({
      error: "CLEVERSEE_API_KEY is not configured",
    });
    expect(await webFetchFromTool(provider, context, { url: "https://example.test/page" })).toEqual(
      { error: "CLEVERSEE_API_KEY is not configured" },
    );
    expect(resolveHostname).not.toHaveBeenCalled();
    expect(peer.fetch).not.toHaveBeenCalled();
  });

  it("supports configured engine types and omits unsupported GlobalAdvanced fields", async () => {
    vi.stubEnv("CLEVERSEE_ENGINE_TYPE", "cnauto");
    const autoPeer = cleverSeeHttpFixture();
    await new CleverSeeWebProvider(autoPeer.network).search({ query: "q", maxResults: 2 }, context);
    expect(autoPeer.calls[0]!.body).toMatchObject({
      engineType: "CNAuto",
      advancedParams: { numResults: "2" },
    });

    vi.stubEnv("CLEVERSEE_ENGINE_TYPE", "GlobalAdvanced");
    const globalPeer = cleverSeeHttpFixture();
    await new CleverSeeWebProvider(globalPeer.network).search(
      { query: "q", maxResults: 2 },
      context,
    );
    expect(globalPeer.calls[0]!.body).toEqual({
      query: "q",
      engineType: "GlobalAdvanced",
    });

    vi.stubEnv("CLEVERSEE_ENGINE_TYPE", "NotAnEngine");
    expect(() => new CleverSeeWebProvider(globalPeer.network)).toThrow(
      'Unknown CLEVERSEE_ENGINE_TYPE "NotAnEngine"',
    );

    vi.stubEnv("CLEVERSEE_ENGINE_TYPE", "constructor");
    expect(() => new CleverSeeWebProvider(globalPeer.network)).toThrow(
      'Unknown CLEVERSEE_ENGINE_TYPE "constructor"',
    );
  });

  it("supports basic and scrape readpage modes and maps markdown with pagination", async () => {
    const basicPeer = cleverSeeHttpFixture();
    expect(
      await webFetchFromTool(new CleverSeeWebProvider(basicPeer.network), context, {
        url: "https://example.test/page",
        maxChars: 100,
      }),
    ).toEqual({
      title: "Source",
      url: "https://example.test/page",
      text: `${"Page text ".repeat(10)}\n\n[Content truncated; continue with offset 100]`,
      truncated: true,
    });
    expect(basicPeer.calls[0]).toMatchObject({
      url: "https://cloud-iqs.aliyuncs.com/readpage/basic",
      body: {
        url: "https://example.test/page",
        formats: ["markdown"],
        maxAge: 0,
      },
    });

    vi.stubEnv("CLEVERSEE_READPAGE_MODE", "scrape");
    const scrapePeer = cleverSeeHttpFixture();
    const paged = await webFetchFromTool(new CleverSeeWebProvider(scrapePeer.network), context, {
      url: "https://example.test/page",
      maxChars: 100,
      offset: 50,
    });
    expect(paged).toMatchObject({
      title: "Source",
      url: "https://example.test/page",
      text: `${"Page text ".repeat(10)}\n\n[Content truncated; continue with offset 150]`,
      truncated: true,
    });
    expect(scrapePeer.calls[0]!.url).toBe("https://cloud-iqs.aliyuncs.com/readpage/scrape");

    vi.stubEnv("CLEVERSEE_READPAGE_MODE", "invalid");
    expect(() => new CleverSeeWebProvider(scrapePeer.network)).toThrow(
      'Unknown CLEVERSEE_READPAGE_MODE "invalid"',
    );
  });

  it("bounds queries, snippets, and result counts, filters unsafe URLs, and handles empty results", async () => {
    const peer = cleverSeeHttpFixture({
      searchResult: {
        pageItems: [
          { link: "https://name:secret@example.test/", title: "Creds", snippet: "hidden" },
          { link: "file:///etc/passwd", title: "File", snippet: "hidden" },
          { link: "http://127.0.0.1/admin", title: "Loopback", snippet: "hidden" },
          { link: "http://localhost:3000/secret", title: "Localhost", snippet: "hidden" },
          { link: "http://169.254.169.254/latest/meta-data/", title: "Meta", snippet: "hidden" },
          {
            link: `https://example.test/${"x".repeat(9_000)}`,
            title: "Oversized",
            snippet: "hidden",
          },
          { link: "https://example.test/first", title: " First ", snippet: "a".repeat(20_000) },
          { link: "https://example.test/second", title: null, snippet: "", mainText: "fallback" },
          { link: "https://example.test/third", title: "Third", snippet: "third" },
        ],
      },
    });
    expect(
      await new CleverSeeWebProvider(peer.network).search(
        { query: "q".repeat(700), maxResults: 2 },
        context,
      ),
    ).toEqual([
      { url: "https://example.test/first", title: "First", snippet: "a".repeat(8_000) },
      {
        url: "https://example.test/second",
        title: "https://example.test/second",
        snippet: "fallback",
      },
    ]);
    expect(String(peer.calls[0]!.body.query)).toHaveLength(500);

    const emptyPeer = cleverSeeHttpFixture({ searchResult: { pageItems: null } });
    expect(
      await new CleverSeeWebProvider(emptyPeer.network).search({ query: "q" }, context),
    ).toEqual([]);
  });

  it.each([
    "http://localhost/private",
    "https://169.254.169.254/",
    "https://name:password@example.test/",
  ])("rejects unsafe page URL %s before any CleverSee request", async (url) => {
    const peer = cleverSeeHttpFixture();
    await expect(new CleverSeeWebProvider(peer.network).fetch({ url }, context)).rejects.toThrow();
    expect(peer.fetch).not.toHaveBeenCalled();
  });

  it("never follows redirects from CleverSee and redacts the API key from error details", async () => {
    const redirectPeer = cleverSeeHttpFixture({
      handler: () =>
        new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
    });
    await expect(
      new CleverSeeWebProvider(redirectPeer.network).search({ query: "q" }, context),
    ).rejects.toThrow("redirected (HTTP 302)");
    expect(redirectPeer.calls).toHaveLength(1);

    const secret = "synthetic-secret-token-value";
    const authPeer = cleverSeeHttpFixture({
      apiKey: secret,
      handler: () => Response.json({ message: `Rejected key ${secret}` }, { status: 401 }),
    });
    const failure = await new CleverSeeWebProvider(authPeer.network)
      .search({ query: "q" }, context)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("HTTP 401");
    expect((failure as Error).message).not.toContain(secret);
  });

  it.each([
    [
      { data: { statusCode: 404, errorMessage: "Target returned HTTP 404", markdown: null } },
      "Target returned HTTP 404",
    ],
    [{ data: { statusCode: 403, errorMessage: null, markdown: null } }, "HTTP 403"],
    [{ data: { statusCode: 200, markdown: " \n", text: null } }, "empty page content"],
    [
      {
        data: {
          statusCode: 200,
          markdown: "body",
          metadata: { redirectedUrl: "javascript:alert(1)" },
        },
      },
      "invalid page URL",
    ],
    [
      {
        data: {
          statusCode: 200,
          markdown: "body",
          metadata: { redirectedUrl: "http://127.0.0.1/internal" },
        },
      },
      "invalid page URL",
    ],
    [{ data: null }, "Invalid CleverSee response"],
  ])("surfaces failed page extraction (%#)", async (readpageResult, message) => {
    const peer = cleverSeeHttpFixture({ readpageResult });
    await expect(
      new CleverSeeWebProvider(peer.network).fetch({ url: "https://example.test/page" }, context),
    ).rejects.toThrow(message);
  });

  it("falls back to nonblank plain text when markdown is whitespace-only", async () => {
    const peer = cleverSeeHttpFixture({
      readpageResult: {
        data: {
          statusCode: 200,
          markdown: " \n\t ",
          text: "  Plain fallback text",
          metadata: { title: "Fallback", url: "https://example.test/page" },
        },
      },
    });
    expect(
      await new CleverSeeWebProvider(peer.network).fetch(
        { url: "https://example.test/page" },
        context,
      ),
    ).toMatchObject({
      title: "Fallback",
      url: "https://example.test/page",
      text: "  Plain fallback text",
      truncated: false,
    });
  });

  it("surfaces malformed JSON and schema errors", async () => {
    const badJsonPeer = cleverSeeHttpFixture({
      handler: () => new Response("not json", { status: 200 }),
    });
    expect(
      await webSearchFromTool(new CleverSeeWebProvider(badJsonPeer.network), context, {
        query: "q",
      }),
    ).toEqual({ error: "Invalid CleverSee response" });

    const badSchemaPeer = cleverSeeHttpFixture({
      searchResult: { pageItems: [{ link: 123 }] },
    });
    expect(
      await webSearchFromTool(new CleverSeeWebProvider(badSchemaPeer.network), context, {
        query: "q",
      }),
    ).toEqual({ error: "Invalid CleverSee response" });
  });

  it("types HTTP 429 and 503 as busy with Retry-After and falls back to direct page fetch", async () => {
    vi.stubEnv("CLEVERSEE_API_KEY", "synthetic-key");
    const busyPeer = cleverSeeHttpFixture({
      handler: () =>
        Response.json(
          { message: "rate limited" },
          { status: 429, headers: { "retry-after": "12" } },
        ),
    });
    const failure = await new CleverSeeWebProvider(busyPeer.network)
      .search({ query: "q" }, context)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WebProviderBusyError);
    expect(failure).toMatchObject({ code: "WEB_PROVIDER_BUSY", retryAfterMs: 12_000 });

    const fallbackCalls: string[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const href = String(input);
      if (href.startsWith("https://example.test/")) {
        fallbackCalls.push("direct");
        return new Response("plain page text", { headers: { "content-type": "text/plain" } });
      }
      fallbackCalls.push("cleversee");
      return new Response(null, { status: 503, headers: { "retry-after": "5" } });
    });
    const provider = createWebProvider("cleversee", {
      fetch,
      resolveHostname: busyPeer.network.resolveHostname,
    });
    expect(
      await webFetchFromTool(provider, context, { url: "https://example.test/page" }),
    ).toMatchObject({ url: "https://example.test/page", text: "plain page text" });
    expect(
      await webFetchFromTool(provider, context, { url: "https://example.test/other" }),
    ).toMatchObject({ url: "https://example.test/other", text: "plain page text" });
    // Second call skips CleverSee during cooldown.
    expect(fallbackCalls).toEqual(["cleversee", "direct", "direct"]);
  });

  it.each(["request", "context"])(
    "makes no requests when the %s signal is already cancelled",
    async (source) => {
      const peer = cleverSeeHttpFixture();
      const controller = new AbortController();
      controller.abort(new Error("Stopped"));
      await expect(
        new CleverSeeWebProvider(peer.network).search(
          {
            query: "q",
            signal: source === "request" ? controller.signal : new AbortController().signal,
          },
          source === "context" ? { ...context, signal: controller.signal } : context,
        ),
      ).rejects.toThrow("Stopped");
      expect(peer.fetch).not.toHaveBeenCalled();
    },
  );

  it.each(["cancel", "timeout"])("interrupts an active HTTP call on %s", async (mode) => {
    const opened = deferred();
    const peer = cleverSeeHttpFixture({
      handler: (call) =>
        new Promise<Response>((_resolve, reject) => {
          opened.resolve();
          call.signal.addEventListener("abort", () => reject(call.signal.reason), {
            once: true,
          });
        }),
    });
    const controller = new AbortController();
    const provider = new CleverSeeWebProvider({
      ...peer.network,
      searchTimeoutMs: mode === "timeout" ? 30 : 5_000,
    });
    const result = provider
      .search({ query: "q", signal: controller.signal }, context)
      .catch((error: unknown) => error);
    await opened.promise;
    if (mode === "cancel") controller.abort(new Error("Stopped"));
    expect(await result).toBeInstanceOf(Error);
    expect(peer.calls[0]!.signal.aborted).toBe(true);
  });
});
