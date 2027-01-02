import type { AdapterContext, AgentToolExecutionResult } from "@rakazo/adapter-kit";
import { WebProviderBusyError } from "@rakazo/adapter-kit";
import { expectLinearTime } from "@rakazo/contracts/test-timing";
import { deferred } from "@rakazo/core/test-async";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { IMAGE_MODEL_CANNOT_SEE } from "../../../media/tool-result-image.prompt.js";
import { webWithProviderFallbacks } from "../../../web/web-fetch-fallback.js";
import {
  clampMaxChars,
  clampMaxResults,
  clampOffset,
  MAX_WEB_FETCH_OFFSET,
  pageWindow,
} from "../../../web/web-limits.js";
import { createWebProvider, resolveWebProviderKind } from "../../../web/web-provider-factory.js";
import { webFetchFromTool, webSearchFromTool } from "../../../web/web-tools.js";
import { FakeWebProvider } from "../fake/fake-web.js";
import {
  extractReadableText,
  KeylessHttpWebProvider,
  parseDuckDuckGoResults,
} from "./keyless-http-web.js";

const ctx: AdapterContext = {
  operationId: "1",
  traceId: "1",
  spaceId: "w",
  userId: "u",
  signal: new AbortController().signal,
};

const publicResolver = async () => [{ address: "203.0.113.10", family: 4 as const }];

describe("web provider factory", () => {
  it("defaults to keyless-http", () => {
    expect(resolveWebProviderKind({})).toBe("keyless-http");
    expect(createWebProvider().describe().id).toBe("keyless-http");
    expect(createWebProvider("fake").describe().id).toBe("fake");
  });
});

describe("keyless HTTP web provider", () => {
  it.each([
    [202, '<form id="challenge-form" action="//duckduckgo.com/anomaly.js"></form>'],
    [204, null],
    [200, '<form id="challenge-form" action="//duckduckgo.com/anomaly.js"></form>'],
  ])("fails over when HTTP %i does not deliver a search result page", async (status, html) => {
    const primary = new KeylessHttpWebProvider({
      fetch: async () => new Response(html, { status }),
      resolveHostname: publicResolver,
    });
    const fallback = new FakeWebProvider();
    fallback.searchHits = [{ url: "https://example.test/", title: "Fallback", snippet: "" }];
    const chain = webWithProviderFallbacks([primary, fallback], [primary, fallback], primary);
    const request = { query: "example" };
    await expect(primary.search(request, ctx)).rejects.toThrow(WebProviderBusyError);
    await expect(chain.search(request, ctx)).resolves.toEqual(fallback.searchHits);
  });

  it("ends the search on a genuine empty results page", async () => {
    const primary = new KeylessHttpWebProvider({
      fetch: async () =>
        new Response(
          '<div class="result result--no-result">No results for challenge anomaly.</div>',
        ),
      resolveHostname: publicResolver,
    });
    const fallback = new FakeWebProvider();
    const provider = webWithProviderFallbacks([primary, fallback], [primary, fallback], primary);
    await expect(provider.search({ query: "challenge anomaly" }, ctx)).resolves.toEqual([]);
    expect(fallback.lastSearch).toBeUndefined();
  });
  it.each([
    "Text/Plain; charset=utf-8",
    "text/markdown",
    "text/csv; charset=utf-8",
    "text/tab-separated-values",
    "text/css",
    "text/javascript",
    "application/javascript",
    "text/x-python",
    "application/x-ndjson",
    "application/x-sh",
    "application/yaml",
    "text/yaml",
    "application/openapi+yaml",
    "application/toml",
  ])("preserves literal %s content through the fetch tool", async (contentType) => {
    const body = "Use <project-root>/src &amp; keep  spacing\n  indented\nempty\t\tcolumn\n";
    const provider = new KeylessHttpWebProvider({
      fetch: async () => new Response(body, { headers: { "content-type": contentType } }),
      resolveHostname: publicResolver,
    });

    await expect(
      webFetchFromTool(provider, ctx, { url: "https://example.test/doc" }),
    ).resolves.toEqual({
      url: "https://example.test/doc",
      title: "Untitled",
      text: body,
      truncated: false,
    });
  });

  it.each(["application/xml", "Text/XML; charset=utf-8"])(
    "preserves %s that is not a feed",
    async (contentType) => {
      const body = `<?xml version="1.0"?>
<urlset>
  <url>
    <loc>https://example.test/a</loc>
    <priority>0.8</priority>
  </url>
</urlset>
`;
      const provider = new KeylessHttpWebProvider({
        fetch: async () => new Response(body, { headers: { "content-type": contentType } }),
        resolveHostname: publicResolver,
      });
      await expect(
        webFetchFromTool(provider, ctx, { url: "https://example.test/sitemap.xml" }),
      ).resolves.toMatchObject({ title: "Untitled", text: body });
    },
  );

  it.each([
    "application/json",
    "Application/JSON; charset=UTF-8",
    "application/problem+json",
    "application/vnd.api+json; charset=utf-8",
    "model/gltf+json",
  ])("preserves JSON values and formatting for %s", async (contentType) => {
    const body = JSON.stringify(
      {
        path: "Use <project-root>/src",
        entity: "&amp;",
        spacing: "keep  spacing",
        markup: "<title>not a page title</title><script>literal text</script>",
      },
      null,
      2,
    );
    const provider = new KeylessHttpWebProvider({
      fetch: async () => new Response(body, { headers: { "content-type": contentType } }),
      resolveHostname: publicResolver,
    });
    await expect(
      webFetchFromTool(provider, ctx, { url: "https://example.test/data" }),
    ).resolves.toEqual({
      url: "https://example.test/data",
      title: "Untitled",
      text: body,
      truncated: false,
    });
  });

  it.each(["text/plain; charset=UTF-8", "application/json", "application/problem+json"])(
    "uses the final response MIME type %s after a redirect",
    async (contentType) => {
      const provider = new KeylessHttpWebProvider({
        fetch: async (input) =>
          String(input).endsWith("/start")
            ? new Response(null, {
                status: 302,
                headers: { location: "/final", "content-type": "text/html" },
              })
            : new Response("Use <project-root>/src", {
                headers: { "content-type": contentType },
              }),
        resolveHostname: publicResolver,
      });
      await expect(
        webFetchFromTool(provider, ctx, { url: "https://example.test/start" }),
      ).resolves.toMatchObject({
        url: "https://example.test/final",
        text: "Use <project-root>/src",
      });
    },
  );

  it.each(["text/plain", "application/json"])("paginates preserved %s", async (contentType) => {
    const body = JSON.stringify({ text: "<x>  ".repeat(50) });
    const provider = new KeylessHttpWebProvider({
      fetch: async () => new Response(body, { headers: { "content-type": contentType } }),
      resolveHostname: publicResolver,
    });
    await expect(
      webFetchFromTool(provider, ctx, { url: "https://example.test/doc", maxChars: 100 }),
    ).resolves.toMatchObject({
      text: `${body.slice(0, 100)}\n\n[Content truncated; continue with offset 100]`,
      truncated: true,
    });
    await expect(
      webFetchFromTool(provider, ctx, {
        url: "https://example.test/doc",
        maxChars: 100,
        offset: 200,
      }),
    ).resolves.toMatchObject({ text: body.slice(200), truncated: false });
  });

  it.each(["text/plain", "application/json"])(
    "keeps the byte limit for %s",
    async (contentType) => {
      const provider = new KeylessHttpWebProvider({
        fetch: async () =>
          new Response("<x>".repeat(40), { headers: { "content-type": contentType } }),
        resolveHostname: publicResolver,
        maxBufferBytes: 100,
      });
      await expect(
        webFetchFromTool(provider, ctx, { url: "https://example.test/doc" }),
      ).resolves.toEqual({
        error: "Response is too large",
      });
    },
  );

  it.each(["text/plain", "application/json"])("cancels an ongoing %s read", async (contentType) => {
    const controller = new AbortController();
    const started = deferred();
    const provider = new KeylessHttpWebProvider({
      fetch: async () =>
        new Response(
          new ReadableStream({
            start() {
              started.resolve();
            },
          }),
          {
            headers: { "content-type": contentType },
          },
        ),
      resolveHostname: publicResolver,
    });
    const pending = webFetchFromTool(
      provider,
      { ...ctx, signal: controller.signal },
      { url: "https://example.test/doc" },
    );
    await started.promise;
    controller.abort(new Error("cancelled"));
    await expect(pending).resolves.toEqual({ error: "cancelled" });
  });

  it("still extracts HTML and does not treat similar media types as plain text", async () => {
    for (const contentType of [
      "text/html; charset=utf-8",
      "text/plain-extra",
      "application/jsonp",
      "application/problem+json-extra",
      "text/html; profile=application/json",
      "application/xhtml+xml",
      "image/svg+xml",
      "text/x-server-parsed-html",
    ]) {
      const provider = new KeylessHttpWebProvider({
        fetch: async () =>
          new Response("<title>Doc</title><p>hello <b>world</b></p>", {
            headers: { "content-type": contentType },
          }),
        resolveHostname: publicResolver,
      });
      const result = await webFetchFromTool(provider, ctx, { url: "https://example.test/doc" });
      expect(result).toMatchObject({ title: "Doc", text: "hello world", truncated: false });
    }
  });

  it("searches via the HTML backend without a vendor API key", async () => {
    const html = `
      <div class="result">
        <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fa">Alpha</a>
        <a class="result__snippet">Snippet A</a>
      </div>
      <div class="result">
        <a class="result__a" href="https://example.test/b">Beta</a>
        <div class="result__snippet">Snippet B</div>
      </div>
    `;
    const fetchMock: typeof fetch = async () =>
      new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    const provider = new KeylessHttpWebProvider({
      fetch: fetchMock,
      resolveHostname: publicResolver,
    });
    const results = await provider.search({ query: "alpha", maxResults: 5 }, ctx);
    expect(results).toEqual([
      { title: "Alpha", url: "https://example.test/a", snippet: "Snippet A" },
      { title: "Beta", url: "https://example.test/b", snippet: "Snippet B" },
    ]);
  });

  it("keeps surrogate pairs intact across fetch-tool pages", async () => {
    const body = `${"a".repeat(99)}😀${"b".repeat(99)}🚀tail`;
    const provider = new KeylessHttpWebProvider({
      fetch: async () => new Response(body, { headers: { "content-type": "text/plain" } }),
      resolveHostname: publicResolver,
    });
    let offset = 0;
    let combined = "";
    for (let page = 0; page < 10; page += 1) {
      const result = await webFetchFromTool(provider, ctx, {
        url: "https://example.test/doc",
        maxChars: 100,
        offset,
      });
      if ("error" in result) throw new Error(result.error);
      if ("kind" in result) throw new Error("expected page text");
      expect(result.text).not.toMatch(/[\uD800-\uDFFF]/u);
      if (!result.truncated) {
        combined += result.text;
        break;
      }
      const content = result.text.split("\n\n[Content truncated;")[0] ?? "";
      expect(content.length).toBeLessThanOrEqual(100);
      combined += content;
      const next = Number(result.text.match(/continue with offset (\d+)/)?.[1]);
      expect(next).toBe(offset + content.length);
      expect(next).toBeGreaterThan(offset);
      offset = next;
    }
    expect(combined).toBe(body);
  });

  it("uses the actual Unicode window length for the read limit", () => {
    expect(pageWindow("a😀tail", 2, 9, 10)).toEqual({
      text: "a\n\n[Content truncated; continue with offset 10]",
      truncated: true,
    });
    expect(pageWindow("a😀tail", 2, 10, 10)).toEqual({
      text: "a\n\n[Content truncated; stopped at the read limit]",
      truncated: true,
    });
  });

  it("does not suggest the same offset when no complete character fits", () => {
    expect(pageWindow("😀tail", 1, 4)).toEqual({
      text: "\n\n[Content truncated; stopped at the read limit]",
      truncated: true,
    });
  });

  it("fetches readable page text with truncation", async () => {
    const long = Array.from({ length: 100 }, (_, i) => `w${i}`).join(" ");
    const html = `<html><head><title>Doc</title></head><body><article><p>${long}</p></article></body></html>`;
    const fetchMock: typeof fetch = async () =>
      new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    const provider = new KeylessHttpWebProvider({
      fetch: fetchMock,
      resolveHostname: publicResolver,
    });
    const result = await provider.fetch({ url: "https://example.test/doc", maxChars: 120 }, ctx);
    expect(result.title).toBeTruthy();
    expect(result.url).toBe("https://example.test/doc");
    expect(result.truncated).toBe(true);
    expect(result.text).toBe(
      `${long.slice(0, 120)}\n\n[Content truncated; continue with offset 120]`,
    );

    const next = await provider.fetch(
      { url: "https://example.test/doc", maxChars: 120, offset: 120 },
      ctx,
    );
    expect(next.text).toBe(
      `${long.slice(120, 240)}\n\n[Content truncated; continue with offset 240]`,
    );

    const last = await provider.fetch(
      { url: "https://example.test/doc", maxChars: 120, offset: 360 },
      ctx,
    );
    expect(last).toMatchObject({ text: long.slice(360), truncated: false });
  });

  it.each([
    [
      "RSS",
      "application/rss+xml",
      `<?xml version="1.0"?><rss version="2.0"><channel><title><![CDATA[News &#8217; feed]]></title>` +
        // One long entry, marked the way an article extractor likes, must not hide the others.
        `<item><title><![CDATA[First]]></title><description><![CDATA[<div class="entry-content">${"<p>A long first entry, with commas, that reads like an article.</p>".repeat(9)}</div>]]></description></item>` +
        `<item><title><![CDATA[How the <style> tag works]]></title><link>https://example.test/style</link><description><![CDATA[Broken <style> here]]></description></item>` +
        `<item><title>Third</title><description>&lt;p&gt;See &lt;a href="https://example.test/more"&gt;more&lt;/a&gt;&amp;hellip;&lt;/p&gt;</description></item></channel></rss>`,
      [
        "How the <style> tag works\nhttps://example.test/style\nBroken",
        "Third\nSee more (https://example.test/more)…",
      ],
    ],
    [
      "Atom",
      "Text/XML; charset=utf-8",
      `<feed xmlns="http://www.w3.org/2005/Atom"><title>News ’ feed</title>` +
        `<entry><title type="html"><![CDATA[A <b>long first entry</b>]]></title><link href="https://example.test/first"/><summary type="html"><![CDATA[<p>Words</p>]]></summary></entry>` +
        `<entry><title>Second</title><summary>Write &amp;lt;br&amp;gt; for &lt;br&gt;</summary><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>One</p><p>Two</p><script>setup()</script></div></content></entry></feed>`,
      [
        "A long first entry\nhttps://example.test/first\nWords",
        "Second\nWrite &lt;br&gt; for <br>\nOne\n\nTwo",
      ],
    ],
  ])("reads every entry of an %s feed", async (_name, contentType, feed, entries) => {
    const provider = new KeylessHttpWebProvider({
      fetch: async () => new Response(feed, { headers: { "content-type": contentType } }),
      resolveHostname: publicResolver,
    });
    const result = await webFetchFromTool(provider, ctx, { url: "https://example.test/feed" });
    expect(result).toMatchObject({ title: "News ’ feed" });
    const { text } = result as { text: string };
    expect(text).toContain("A long first entry");
    for (const entry of entries) expect(text).toContain(`\n\n${entry}`);
    expect(text).not.toMatch(/CDATA|\]\]>|<p>|entry-content|setup/);
  });

  it.each([
    [
      "nested HTML",
      `<rss><channel><item><description><![CDATA[${"<div>".repeat(40_000)}deep]]></description></item></channel></rss>`,
    ],
    [
      "XHTML elements",
      `<feed><entry><content><div xmlns="http://www.w3.org/1999/xhtml">deep${"<p>a</p>".repeat(20_000)}</div></content></entry></feed>`,
    ],
    [
      "fields inside fields",
      `<feed><entry>${'<a><b xmlns="http://www.w3.org/1999/xhtml">x'.repeat(2_000)}deep${"</b></a>".repeat(2_000)}</entry></feed>`,
    ],
    [
      "an entity of its own",
      `<!DOCTYPE rss [<!ENTITY big "${"a".repeat(100_000)}">]><rss><channel><title>deep${"&big;".repeat(20_000)}</title></channel></rss>`,
    ],
  ])("reads a feed full of %s in linear time", async (_name, feed) => {
    const provider = new KeylessHttpWebProvider({
      fetch: async () => new Response(feed, { headers: { "content-type": "application/rss+xml" } }),
      resolveHostname: publicResolver,
    });
    await expectLinearTime(async () => {
      const result = await webFetchFromTool(provider, ctx, { url: "https://example.test/feed" });
      expect((result as { text: string }).text).toContain("deep");
    });
  });

  it("keeps a listing preview URL without accepting credentials or non-HTTPS images", async () => {
    const listing = (image: string) => {
      const html = `<html><head><meta property="og:image" content="${image}"></head><body><p>Daypack</p></body></html>`;
      const provider = new KeylessHttpWebProvider({
        fetch: async () => new Response(html, { headers: { "content-type": "text/html" } }),
        resolveHostname: publicResolver,
      });
      return webFetchFromTool(provider, ctx, { url: "https://shop.example.test/packs/blue" });
    };
    expect(await listing("../blue.jpg")).toMatchObject({
      previewImageUrl: "https://shop.example.test/blue.jpg",
      text: "Daypack",
    });
    for (const image of [
      "http://shop.example.test/photo",
      "https://user@shop.example.test/photo",
      "//192.168.1.1/photo",
      "https://printer.local/photo",
      "https://[::1]/photo",
      "data:image/png,abc",
    ]) {
      expect(await listing(image)).not.toHaveProperty("previewImageUrl");
    }
  });

  it("keeps paragraphs, lists, table rows, code and link addresses apart", async () => {
    const prose = "A long sentence, with commas, so the extractor keeps this article. ".repeat(8);
    const html = `<html><head><title>Plans</title></head><body><article>
      <p>${prose}First end.</p><p>Second. See <a href="/limits">rate limits</a>, <a href="#top">top</a>,
      <a href="javascript:alert(1)">run</a> and <a href="https://example.test/raw">https://example.test/raw</a>.</p>
      <ul><li>Alpha</li><li>
        Beta</li></ul>
      <table><tr><th>Plan</th><th>Price</th></tr><tr>
        <td><p>Pro</p></td>
        <td>20</td></tr></table>
      <table><tr><td><pre>1\n2</pre></td><td><pre>one()\ntwo()</pre></td></tr></table>
      <div>Intro<p>Last.</p></div></article></body></html>`;
    const { text } = await extractReadableText(html, "https://example.test/plans");
    const lines = text.split("\n").map((line) => line.trim());
    expect(lines).toEqual(
      expect.arrayContaining(["- Alpha", "- Beta", "Plan | Price", "Pro | 20", "one()", "two()"]),
    );
    expect(lines).toEqual(expect.arrayContaining(["Intro", "Last."]));
    expect(text).toMatch(/First end\.\n+\s*Second\./);
    expect(text).toContain("rate limits (https://example.test/limits), top,");
    expect(text).not.toContain("javascript:");
    expect(text).not.toContain("raw (");
  });

  it("falls back to HTML strip when Readability finds nothing", async () => {
    const extracted = await extractReadableText(
      "<html><title>Plain</title><body><div>just text here</div></body></html>",
      "https://example.test/",
    );
    expect(extracted.title).toBe("Plain");
    expect(extracted.text).toContain("just text here");
  });

  it("keeps the HTML strip fallback's output", async () => {
    const html = [
      "<frameset><TITLE lang=en>A  <b>page</b></title><style>p{}</style>",
      "<script type=x>var a = '<p>no</p>';</SCRIPT>keep 1 < 2 and <> too",
      "<p>one</p>   \n\n\n\n<div>two</div><script>unclosed</frameset>",
    ].join("");
    expect(await extractReadableText(html, "https://example.test/")).toEqual({
      title: "A <b>page</b>",
      text: "A page keep 1 too one\n\n two unclosed",
    });
  });

  it.each([
    ["unclosed tags", "<a".repeat(60_000)],
    ["unclosed scripts", "<script>".repeat(40_000)],
    ["unclosed titles", "<title>".repeat(40_000)],
    ["unclosed styles", "<style>".repeat(40_000)],
    ["whitespace runs", `<p>a${" ".repeat(60_000)}b</p>`],
    [
      "nested elements",
      '<div><div><span><i></i></span><a href="/">x</a></div></div>'.repeat(5_000),
    ],
    ["table rows", `<table>${"<tr><td>a</td><td>b</td></tr>".repeat(3_000)}</table>`],
    ["links", `<p>${'<a href="/a">a</a>, '.repeat(9_000)}</p>`],
  ])("extracts a page full of %s in linear time", async (_name, html) => {
    await expectLinearTime(() => extractReadableText(html, "https://example.test/"));
  });

  it("keeps the text of a page too large for article extraction", async () => {
    const html = `<html><head><title>Big</title></head><body><nav>Menu</nav>${"<div><span>row</span></div>".repeat(6_000)}<p>Closing paragraph</p></body></html>`;
    const page = await extractReadableText(html, "https://example.test/");
    expect(page.title).toBe("Big");
    expect(page.text).toContain("Menu");
    expect(page.text).toContain("Closing paragraph");
  });

  it("decodes entities in the HTML strip fallback after removing tags", async () => {
    const html = `<title>Q&amp;A</title>${"<div><span>row</span></div>".repeat(6_000)}<p>Tom&#39;s&nbsp;&lt;b&gt; costs &quot;&#163;5&quot; &amp;lt;</p>`;
    const page = await extractReadableText(html, "https://example.test/");
    expect(page.title).toBe("Q&A");
    expect(page.text.split("\n").at(-1)).toMatch(/Tom's\s<b> costs "£5" &lt;$/);
  });

  it("parses HTML search results with a cap", async () => {
    const html = Array.from({ length: 12 }, (_, i) => {
      return `<div class="result"><a class="result__a" href="https://example.test/${i}">T${i}</a><div class="result__snippet">S${i}</div></div>`;
    }).join("");
    expect(await parseDuckDuckGoResults(html, 3)).toHaveLength(3);
  });

  it("leaves out ads, which do not count toward the cap", async () => {
    const html = `
      <div class="result results_links results_links_deep result--ad ">
        <a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=shop.example&amp;u3=https%3A%2F%2Fshop.example%2F">Buy now</a>
        <a class="result__snippet">Sponsored</a>
      </div>
      <div class="result results_links results_links_deep web-result ">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fa">Alpha</a>
        <a class="result__snippet">Snippet A</a>
      </div>
    `;
    expect(await parseDuckDuckGoResults(html, 1)).toEqual([
      { title: "Alpha", url: "https://example.test/a", snippet: "Snippet A" },
    ]);
  });
});

describe("keyless HTTP image fetch", () => {
  const png = () =>
    sharp({ create: { width: 30, height: 20, channels: 3, background: "#204080" } })
      .png()
      .toBuffer();
  const serving = (body: Uint8Array, contentType: string, maxBufferBytes?: number) =>
    new KeylessHttpWebProvider({
      fetch: async () =>
        new Response(new Uint8Array(body), { headers: { "content-type": contentType } }),
      resolveHostname: publicResolver,
      ...(maxBufferBytes ? { maxBufferBytes } : {}),
    });

  it.each(["image/png", "application/octet-stream"])(
    "hands a picture served as %s to a vision model as image input",
    async (contentType) => {
      const result = (await webFetchFromTool(
        serving(await png(), contentType),
        ctx,
        { url: "https://example.test/chart" },
        true,
      )) as AgentToolExecutionResult;
      expect(result.kind).toBe("agent_tool_result");
      expect(result.details).toEqual({
        url: "https://example.test/chart",
        mimeType: "image/png",
        width: 30,
        height: 20,
      });
      expect(result.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    },
  );

  it("tells a text-only model the URL is an image without sending it", async () => {
    await expect(
      webFetchFromTool(serving(await png(), "image/png"), ctx, {
        url: "https://example.test/chart",
      }),
    ).resolves.toEqual({
      url: "https://example.test/chart",
      mimeType: "image/png",
      error: IMAGE_MODEL_CANNOT_SEE,
    });
  });

  it("refuses an image over the download limit", async () => {
    const big = await png();
    const result = await webFetchFromTool(
      serving(big, "image/png", big.byteLength - 1),
      ctx,
      { url: "https://example.test/chart" },
      true,
    );
    expect(result).toEqual({ error: "Response is too large" });
  });

  it("names an image format it cannot read instead of returning its bytes as text", async () => {
    const result = await webFetchFromTool(
      serving(new Uint8Array([0, 0, 0, 28, 102, 116, 121, 112]), "image/avif"),
      ctx,
      { url: "https://example.test/photo.avif" },
      true,
    );
    expect(result).toEqual({
      error:
        "https://example.test/photo.avif is an image in a format that cannot be read (image/avif).",
    });
  });

  it("says a PDF cannot be read instead of returning its bytes as text", async () => {
    const result = await webFetchFromTool(
      serving(new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<< >>\nstream\n"), "application/pdf"),
      ctx,
      { url: "https://example.test/report.pdf" },
      true,
    );
    expect(result).toEqual({
      error: "https://example.test/report.pdf is a PDF, which cannot be read as text.",
    });
  });
});

describe("web tool apply with fake provider", () => {
  it("returns injected search and fetch results", async () => {
    const fake = new FakeWebProvider();
    fake.searchHits = [
      { title: "One", url: "https://example.test/1", snippet: "s1" },
      { title: "Two", url: "https://example.test/2", snippet: "s2" },
    ];
    fake.fetchResult = {
      url: "https://example.test/1",
      title: "One",
      text: "Body text",
      truncated: false,
    };

    await expect(webSearchFromTool(fake, ctx, { query: "q", maxResults: 1 })).resolves.toEqual({
      results: [{ title: "One", url: "https://example.test/1", snippet: "s1" }],
    });
    expect(fake.lastSearch?.query).toBe("q");

    await expect(
      webFetchFromTool(fake, ctx, { url: "https://example.test/1", maxChars: 100 }),
    ).resolves.toEqual({
      url: "https://example.test/1",
      title: "One",
      text: "Body text",
      truncated: false,
    });
  });

  it("surfaces provider errors as tool errors", async () => {
    const fake = new FakeWebProvider();
    fake.searchError = new Error("boom");
    await expect(webSearchFromTool(fake, ctx, { query: "q" })).resolves.toEqual({
      error: "boom",
    });
  });
});

describe("web tool clamps", () => {
  it("clamps maxResults and maxChars", () => {
    expect(clampMaxResults(undefined)).toBe(5);
    expect(clampMaxResults(100)).toBe(10);
    expect(clampMaxResults(0)).toBe(1);
    expect(clampMaxChars(undefined)).toBe(8_000);
    expect(clampMaxChars(10)).toBe(100);
    expect(clampMaxChars(999_999)).toBe(50_000);
  });

  it("uses the defaults when a model sends null, an empty string or a boolean", () => {
    for (const value of [null, "", "  ", true, false, {}, []]) {
      expect(clampMaxResults(value)).toBe(5);
      expect(clampMaxChars(value)).toBe(8_000);
    }
  });

  it("still reads numbers and numeric strings", () => {
    expect(clampMaxResults("3")).toBe(3);
    expect(clampMaxChars("2000")).toBe(2_000);
    expect(clampMaxResults(0)).toBe(1);
    expect(clampMaxChars("0")).toBe(100);
  });

  it("bounds offset and names the next read in a cut", () => {
    expect(clampOffset(undefined)).toBe(0);
    expect(clampOffset(-4)).toBe(0);
    expect(clampOffset(1.9)).toBe(1);
    expect(clampOffset(MAX_WEB_FETCH_OFFSET)).toBe(MAX_WEB_FETCH_OFFSET);
    expect(() => clampOffset(MAX_WEB_FETCH_OFFSET + 1)).toThrow(
      `web_fetch can skip at most ${MAX_WEB_FETCH_OFFSET} characters.`,
    );
    expect(pageWindow("cdefgh", 4, 2)).toEqual({
      text: "cdef\n\n[Content truncated; continue with offset 6]",
      truncated: true,
    });
    expect(pageWindow("ab", 4, 0)).toEqual({ text: "ab", truncated: false });
    expect(pageWindow("abcdef", 4, MAX_WEB_FETCH_OFFSET - 1)).toEqual({
      text: "abcd\n\n[Content truncated; stopped at the read limit]",
      truncated: true,
    });
  });

  it("reads the next fake window and ignores a negative offset", async () => {
    const fake = new FakeWebProvider();
    fake.fetchResult = { ...fake.fetchResult, text: "abcdefghij" };
    await expect(
      fake.fetch({ url: "https://example.test/1", maxChars: 4, offset: 2 }, ctx),
    ).resolves.toMatchObject({
      text: "cdef\n\n[Content truncated; continue with offset 6]",
      truncated: true,
    });
    await expect(
      fake.fetch({ url: "https://example.test/1", maxChars: 4, offset: -3 }, ctx),
    ).resolves.toMatchObject({
      text: "abcd\n\n[Content truncated; continue with offset 4]",
      truncated: true,
    });
    expect(fake.lastFetch?.offset).toBe(-3);

    const rejected = new FakeWebProvider();
    await expect(
      webFetchFromTool(rejected, ctx, {
        url: "https://example.test/1",
        offset: MAX_WEB_FETCH_OFFSET + 1,
      }),
    ).resolves.toEqual({
      error: `web_fetch can skip at most ${MAX_WEB_FETCH_OFFSET} characters.`,
    });
    expect(rejected.lastFetch).toBeUndefined();
  });
});
