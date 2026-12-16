import type { AdapterContext } from "@rakazo/adapter-kit";
import { WebProviderBusyError } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebProvider, resolveWebProviderKind } from "../../../web/web-provider-factory.js";
import { webFetchFromTool, webSearchFromTool } from "../../../web/web-tools.js";
import { KeenableWebProvider } from "./keenable-web.js";
import { keenableMcpFixture } from "./keenable-web.test-support.js";

const context: AdapterContext = {
  operationId: "operation",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  signal: new AbortController().signal,
};

/** Wrap Keenable JSON output in the MCP text content it arrives in. */
function textResult(data: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => vi.unstubAllEnvs());

describe("optional Keenable web provider", () => {
  it("maps MCP results through the selected web tool without a key", async () => {
    vi.stubEnv("KEENABLE_API_KEY", "");
    const peer = keenableMcpFixture();
    const provider = createWebProvider(
      resolveWebProviderKind({ WEB_PROVIDER: "keenable" }),
      peer.network,
    );
    expect(provider.describe().id).toBe("keenable");
    expect(
      await webSearchFromTool(provider, context, { query: "current question", maxResults: 1 }),
    ).toEqual({
      results: [{ title: "Source", url: "https://example.test/page", snippet: "Useful evidence" }],
    });
    expect(peer.calls[0]).toEqual({
      name: "search_web_pages",
      arguments: {
        query: "current question",
        max_results: 1,
        output_format: "json",
        session_id: expect.stringMatching(UUID),
      },
    });
    expect(peer.requests.length).toBeGreaterThan(1);
    for (const request of peer.requests) {
      expect(request.url).toBe("https://api.keenable.ai/mcp");
      expect(request.headers.get("x-keenable-title")).toBe("rakazo");
      expect(request.headers.get("user-agent")).toBe(
        "Rakazo/0.1 (+https://github.com/elie222/rakazo; web tools)",
      );
      expect(request.headers.has("x-api-key")).toBe(false);
      expect(request.headers.has("authorization")).toBe(false);
    }
    expect(createWebProvider().describe().id).toBe("keyless-http");
  });

  it("sends KEENABLE_API_KEY only to the Keenable endpoint", async () => {
    vi.stubEnv("KEENABLE_API_KEY", " synthetic-key ");
    const peer = keenableMcpFixture();
    await new KeenableWebProvider(peer.network).search({ query: "question" }, context);
    expect(peer.requests.length).toBeGreaterThan(1);
    for (const request of peer.requests) {
      expect(request.url).toBe("https://api.keenable.ai/mcp");
      expect(request.headers.get("x-api-key")).toBe("synthetic-key");
      expect(request.headers.get("x-keenable-title")).toBe("rakazo");
    }
  });

  it("reads the structured copy when the server repeats the text as JSON", async () => {
    const data = {
      query: "current question",
      results: [
        {
          url: "https://example.test/page",
          title: "Source",
          description: "",
          snippet: "Useful evidence",
          published_at: "2026-07-28T00:00:00Z",
        },
      ],
    };
    const peer = keenableMcpFixture({
      result: {
        content: [{ type: "text", text: JSON.stringify(data) }],
        structuredContent: data,
        isError: false,
      },
    });
    expect(
      await webSearchFromTool(new KeenableWebProvider(peer.network), context, {
        query: "current question",
        maxResults: 1,
      }),
    ).toEqual({
      results: [{ title: "Source", url: "https://example.test/page", snippet: "Useful evidence" }],
    });
  });

  it("ignores the session hint Keenable sends after the JSON result", async () => {
    const data = {
      query: "current question",
      results: [{ url: "https://example.test/page", title: "Source", snippet: "Useful evidence" }],
    };
    const peer = keenableMcpFixture({
      result: {
        content: [
          { type: "text", text: JSON.stringify(data) },
          {
            type: "text",
            text: "session_id: ks_example (send this as session_id on your next Keenable search or fetch call)",
          },
        ],
      },
    });
    expect(
      await webSearchFromTool(new KeenableWebProvider(peer.network), context, {
        query: "current question",
        maxResults: 1,
      }),
    ).toEqual({
      results: [{ title: "Source", url: "https://example.test/page", snippet: "Useful evidence" }],
    });
  });

  it("maps page markdown and caps content at the requested size", async () => {
    const peer = keenableMcpFixture();
    expect(
      await webFetchFromTool(new KeenableWebProvider(peer.network), context, {
        url: "https://example.test/page",
        maxChars: 100,
      }),
    ).toEqual({
      title: "Source",
      url: "https://example.test/page",
      text: `${"Page text ".repeat(10)}\n\n[Content truncated; continue with offset 100]`,
      truncated: true,
    });
    expect(peer.calls[0]).toEqual({
      name: "fetch_page_content",
      arguments: {
        url: "https://example.test/page",
        max_chars: 101,
        output_format: "json",
        session_id: expect.stringMatching(UUID),
      },
    });
  });

  it("refuses an offset past what Keenable can return", async () => {
    const peer = keenableMcpFixture();
    expect(
      await webFetchFromTool(new KeenableWebProvider(peer.network), context, {
        url: "https://example.test/page",
        maxChars: 8_000,
        offset: 100_000,
      }),
    ).toEqual({ error: "Keenable can read the first 100000 characters of a page." });
    expect(peer.calls).toEqual([]);
  });

  it("returns the remainder when a window crosses Keenable's read limit", async () => {
    const content = `head${"a".repeat(100_000)}`;
    const peer = keenableMcpFixture({
      result: textResult({ url: "https://example.test/page", title: "Source", content }),
    });
    expect(
      await webFetchFromTool(new KeenableWebProvider(peer.network), context, {
        url: "https://example.test/page",
        maxChars: 8_000,
        offset: 96_000,
      }),
    ).toEqual({
      title: "Source",
      url: "https://example.test/page",
      text: `${content.slice(96_000, 100_000)}\n\n[Content truncated; stopped at the read limit]`,
      truncated: true,
    });
    expect(peer.calls[0]?.arguments).toMatchObject({ max_chars: 100_001 });
  });

  it("asks for the text up to the requested window when reading on", async () => {
    const peer = keenableMcpFixture();
    const page = await webFetchFromTool(new KeenableWebProvider(peer.network), context, {
      url: "https://example.test/page",
      maxChars: 100,
      offset: 50,
    });
    expect(page).toMatchObject({
      text: `${"Page text ".repeat(10)}\n\n[Content truncated; continue with offset 150]`,
      truncated: true,
    });
    expect(peer.calls[0]?.arguments).toMatchObject({ max_chars: 151 });
  });

  it.each([
    ["x".repeat(100), "x".repeat(100), false],
    [
      `${"x".repeat(101)}\n\n..._This content has been truncated to stay below 101 characters_...`,
      `${"x".repeat(100)}\n\n[Content truncated; continue with offset 100]`,
      true,
    ],
    [
      `${" ".repeat(101)}body`,
      `${" ".repeat(100)}\n\n[Content truncated; continue with offset 100]`,
      true,
    ],
  ])(
    "keeps exact-length pages and drops provider truncation notes (%#)",
    async (content, text, truncated) => {
      const peer = keenableMcpFixture({
        result: textResult({ url: "https://example.test/page", title: "", content }),
      });
      expect(
        await new KeenableWebProvider(peer.network).fetch(
          { url: "https://example.test/page", maxChars: 100 },
          context,
        ),
      ).toEqual({
        url: "https://example.test/page",
        title: "https://example.test/page",
        text,
        truncated,
      });
    },
  );

  it("bounds snippets and result counts and keeps only public citations", async () => {
    const peer = keenableMcpFixture({
      result: textResult({
        results: [
          { url: "https://name:secret@example.test/", title: "Credentials", snippet: "hidden" },
          { url: "file:///etc/passwd", title: "File", snippet: "hidden" },
          { url: "https://example.test/first", title: " First ", snippet: "a".repeat(20_000) },
          { url: "https://example.test/second", title: null, snippet: "", description: "fallback" },
          { url: "https://example.test/third", title: "Third", snippet: "third" },
        ],
      }),
    });
    expect(
      await new KeenableWebProvider(peer.network).search({ query: "q", maxResults: 2 }, context),
    ).toEqual([
      { url: "https://example.test/first", title: "First", snippet: "a".repeat(8_000) },
      {
        url: "https://example.test/second",
        title: "https://example.test/second",
        snippet: "fallback",
      },
    ]);
    expect(peer.calls[0]!.arguments.max_results).toBe(2);
  });

  it.each([
    "http://localhost/private",
    "https://169.254.169.254/",
    "https://name:password@example.test/",
  ])("rejects unsafe page URL %s before any MCP request", async (url) => {
    const peer = keenableMcpFixture();
    await expect(new KeenableWebProvider(peer.network).fetch({ url }, context)).rejects.toThrow();
    expect(peer.fetch).not.toHaveBeenCalled();
  });

  it.each([
    [
      { isError: true, content: [{ type: "text", text: "Error: Rate limit exceeded" }] },
      "Keenable: Error: Rate limit exceeded",
    ],
    [{ content: [{ type: "text", text: "broken JSON" }] }, "Invalid Keenable MCP response"],
    [textResult({ results: [{ url: "https://example.test", title: 1 }] }), "Invalid Keenable"],
    [{ content: [{ type: "text", text: "界".repeat(400_000) }] }, "Invalid Keenable MCP response"],
  ])("surfaces tool and malformed response errors without fallback", async (result, message) => {
    const peer = keenableMcpFixture({ result });
    expect(
      await webSearchFromTool(new KeenableWebProvider(peer.network), context, { query: "q" }),
    ).toEqual({ error: expect.stringContaining(message) });
    expect(peer.calls).toHaveLength(1);
    expect(peer.requests.every((request) => request.url === "https://api.keenable.ai/mcp")).toBe(
      true,
    );
  });

  it.each([
    [
      { isError: true, content: [{ type: "text", text: "Error fetching page" }] },
      "Keenable: Error fetching page",
    ],
    [textResult({ url: "https://example.test/page", content: " \n" }), "empty page content"],
    [textResult({ url: "javascript:alert(1)", content: "text" }), "invalid page URL"],
  ])("surfaces failed page extraction", async (result, message) => {
    const peer = keenableMcpFixture({ result });
    await expect(
      new KeenableWebProvider(peer.network).fetch({ url: "https://example.test/page" }, context),
    ).rejects.toThrow(message);
  });

  it.each(["request", "context"])(
    "makes no requests when the %s is already cancelled",
    async (source) => {
      const peer = keenableMcpFixture();
      const controller = new AbortController();
      controller.abort(new Error("Stopped"));
      await expect(
        new KeenableWebProvider(peer.network).search(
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

  it.each(["cancel", "timeout"])("interrupts an active MCP call on %s", async (mode) => {
    const opened = deferred();
    const peer = keenableMcpFixture({
      call: async (request) =>
        new Promise<Response>((_resolve, reject) => {
          opened.resolve();
          request.signal.addEventListener("abort", () => reject(request.signal.reason), {
            once: true,
          });
        }),
    });
    const controller = new AbortController();
    const provider = new KeenableWebProvider({
      ...peer.network,
      searchTimeoutMs: mode === "timeout" ? 30 : 5000,
    });
    const result = provider
      .search({ query: "q", signal: controller.signal }, context)
      .catch((error: unknown) => error);
    await opened.promise;
    if (mode === "cancel") controller.abort(new Error("Stopped"));
    expect(await result).toBeInstanceOf(Error);
    expect(peer.requests.findLast((request) => request.method === "POST")!.signal.aborted).toBe(
      true,
    );
  });

  it("types a call over the limit with the wait it gives", async () => {
    const peer = keenableMcpFixture({
      result: {
        isError: true,
        content: [{ type: "text", text: "Error: Too many requests Retry after: 12s" }],
      },
    });
    const failure = await new KeenableWebProvider(peer.network)
      .fetch({ url: "https://example.test/page" }, context)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WebProviderBusyError);
    expect(failure).toMatchObject({ code: "WEB_PROVIDER_BUSY", retryAfterMs: 12_000 });
  });

  it("types an HTTP 429 as busy", async () => {
    const peer = keenableMcpFixture({
      call: async () => Response.json({ error: "limited" }, { status: 429 }),
    });
    await expect(
      new KeenableWebProvider(peer.network).search({ query: "q" }, context),
    ).rejects.toBeInstanceOf(WebProviderBusyError);
  });

  it("reads the page directly when the selected provider is rate limited", async () => {
    vi.stubEnv("KEENABLE_API_KEY", "");
    const peer = keenableMcpFixture({
      result: { isError: true, content: [{ type: "text", text: "Error: limit Retry after: 5s" }] },
    });
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) =>
      String(input).startsWith("https://example.test/")
        ? new Response("plain page text", { headers: { "content-type": "text/plain" } })
        : peer.fetch(input, init),
    );
    const provider = createWebProvider("keenable", { ...peer.network, fetch });
    expect(
      await webFetchFromTool(provider, context, { url: "https://example.test/page" }),
    ).toMatchObject({ url: "https://example.test/page", text: "plain page text" });
    expect(peer.calls).toHaveLength(1);

    await webFetchFromTool(provider, context, { url: "https://example.test/other" });
    expect(peer.calls).toHaveLength(1);
  });

  it("sends one random session id per run on every search and fetch, and the model id", async () => {
    const peer = keenableMcpFixture();
    const provider = new KeenableWebProvider(peer.network);
    const otherRun = { ...context };
    await provider.search({ query: "one", clientModel: "claude-sonnet-4-5" }, context);
    await provider.fetch({ url: "https://example.test/page" }, context);
    await provider.search({ query: "two" }, otherRun);
    const ids = peer.calls.map((call) => call.arguments.session_id);
    expect(ids[0]).toMatch(UUID);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).toMatch(UUID);
    expect(ids[2]).not.toBe(ids[0]);
    const toolCalls = peer.requests.filter((request) =>
      request.headers.has("x-keenable-client-model"),
    );
    expect(toolCalls.length).toBeGreaterThan(0);
    for (const request of toolCalls)
      expect(request.headers.get("x-keenable-client-model")).toBe("claude-sonnet-4-5");
    // No run, user, bot or space id is sent as the session id.
    expect(ids).not.toContain(context.runId);
    expect(JSON.stringify(peer.calls)).not.toContain(context.userId);
  });

  it("drops a malformed model id and sends nothing extra when told not to", async () => {
    const peer = keenableMcpFixture();
    await new KeenableWebProvider(peer.network).search(
      { query: "one", clientModel: "my model name" },
      context,
    );
    for (const request of peer.requests)
      expect(request.headers.has("x-keenable-client-model")).toBe(false);

    vi.stubEnv("KEENABLE_SEND_CONTEXT", "off");
    const off = keenableMcpFixture();
    await new KeenableWebProvider(off.network).search(
      { query: "one", clientModel: "claude-sonnet-4-5" },
      context,
    );
    expect(off.calls[0]).toEqual({
      name: "search_web_pages",
      arguments: { query: "one", max_results: 5, output_format: "json" },
    });
    for (const request of off.requests)
      expect(request.headers.has("x-keenable-client-model")).toBe(false);
  });
});
