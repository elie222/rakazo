import { describe, expect, it } from "vitest";
import type { ResolveHostname } from "../network/network-address.js";
import {
  NotRemoteMcpServerError,
  readRemoteMcpDetails,
  truncateListingDescription,
} from "./remote-mcp-details.js";

const resolveHostname: ResolveHostname = async () => [{ address: "203.0.113.10", family: 4 }];

function sites(routes: Record<string, () => Response>): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const route = routes[`${init?.method ?? "GET"} ${url.origin}${url.pathname}`];
    return route ? route() : new Response("", { status: 404 });
  };
}

const homepage = () =>
  new Response(
    `<html><head><title>Acme | Plan work</title>
      <meta name="description" content="Plan work with Acme.">
      <link rel="icon" href="/favicon.ico">
      <link rel="apple-touch-icon" href="/touch.png"></head></html>`,
    { headers: { "content-type": "text/html" } },
  );

describe("readRemoteMcpDetails", () => {
  it("names a server that wants sign-in from its resource metadata and its homepage", async () => {
    const details = await readRemoteMcpDetails("https://mcp.acme.com/mcp", {
      resolveHostname,
      fetch: sites({
        "POST https://mcp.acme.com/mcp": () =>
          new Response("", {
            status: 401,
            headers: {
              "www-authenticate":
                'Bearer resource_metadata="https://mcp.acme.com/.well-known/oauth-protected-resource/mcp"',
            },
          }),
        "GET https://mcp.acme.com/.well-known/oauth-protected-resource/mcp": () =>
          Response.json({ resource: "https://mcp.acme.com/mcp", resource_name: "Acme MCP Server" }),
        "GET https://acme.com/": homepage,
      }),
    });
    expect(details).toEqual({
      name: "Acme",
      description: "Plan work with Acme.",
      website: "https://acme.com/",
      logo: "https://acme.com/touch.png",
    });
  });

  it("prefers what an open server says about itself", async () => {
    const details = await readRemoteMcpDetails("https://mcp.acme.com/mcp", {
      resolveHostname,
      fetch: sites({
        "POST https://mcp.acme.com/mcp": () =>
          new Response(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: { serverInfo: { name: "acme", title: "Acme Tasks", version: "1" } },
            })}\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          ),
        "GET https://acme.com/": homepage,
      }),
    });
    expect(details.name).toBe("Acme Tasks");
    expect(details.description).toBe("Plan work with Acme.");
  });

  it.each([
    ["CRLF", "\r\n", "text/event-stream"],
    ["CR", "\r", "text/event-stream"],
    ["LF", "\n", "Text/Event-Stream; charset=utf-8"],
  ])(
    "skips SSE priming and notifications with %s lines and reads the initialize result",
    async (_, eol, contentType) => {
      const payloadLines = JSON.stringify(
        {
          jsonrpc: "2.0",
          id: 1,
          result: { serverInfo: { name: "acme", title: "Acme Primed", version: "1" } },
        },
        null,
        2,
      )
        .split("\n")
        .map((line) => `data: ${line}`)
        .join(eol);
      const sse = [
        "id: 1",
        "data:",
        "",
        "event: message",
        `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}`,
        "",
        "event: message",
        payloadLines,
        "",
        "",
      ].join(eol);
      const details = await readRemoteMcpDetails("https://mcp.acme.com/mcp", {
        resolveHostname,
        fetch: sites({
          "POST https://mcp.acme.com/mcp": () =>
            new Response(sse, { headers: { "content-type": contentType } }),
          "GET https://acme.com/": homepage,
        }),
      });
      expect(details.name).toBe("Acme Primed");
    },
  );

  it("refuses a URL that is not an MCP server", async () => {
    await expect(
      readRemoteMcpDetails("https://acme.com/", {
        resolveHostname,
        fetch: sites({ "GET https://acme.com/": homepage }),
      }),
    ).rejects.toBeInstanceOf(NotRemoteMcpServerError);
  });
});

describe("truncateListingDescription", () => {
  it("returns text within the limit unchanged, after stripping NULs and trimming", () => {
    expect(truncateListingDescription("\0  Search tickets\u0000.  ", 300)).toBe("Search tickets.");
    const exact = "a".repeat(300);
    expect(truncateListingDescription(exact, 300)).toBe(exact);
  });

  it("ends long text at a word boundary with an ellipsis, within the limit", () => {
    const text = Array.from({ length: 80 }, (_, i) => "word" + i).join(" ");
    const result = truncateListingDescription(text, 300);
    expect([...result].length).toBeLessThanOrEqual(300);
    expect(result.endsWith("…")).toBe(true);
    const kept = result.slice(0, -1);
    expect(text.startsWith(kept + " ")).toBe(true);
  });

  it("drops dangling punctuation before the ellipsis", () => {
    // 59 words of 4 chars + spaces = 295 code points, then a comma, so the cut lands after ",".
    const text = `${"word ".repeat(59)}, and more words follow here to pass the limit`;
    const result = truncateListingDescription(text, 300);
    expect(result).toBe(`${"word ".repeat(59).trimEnd()}…`);
  });

  it("counts surrogate pairs as code points and keeps them whole", () => {
    const text = "😀 ".repeat(200);
    const result = truncateListingDescription(text, 300);
    expect([...result].length).toBeLessThanOrEqual(300);
    expect(result.endsWith("😀…")).toBe(true);
    expect(truncateListingDescription("中".repeat(400), 300)).toBe("中".repeat(299) + "…");
  });

  it("hard-slices a single unbroken token that exceeds the limit", () => {
    const url = "https://example.test/" + "a".repeat(400);
    const result = truncateListingDescription(url, 300);
    expect([...result].length).toBe(300);
    expect(result).toBe(url.slice(0, 299) + "…");
  });

  it("shortens long public MCP tool descriptions at a word boundary", async () => {
    const description = Array.from({ length: 80 }, (_, i) => "word" + i).join(" ");
    const details = await readRemoteMcpDetails("https://mcp.acme.com/mcp", {
      resolveHostname,
      includeTools: true,
      fetch: sites({
        "POST https://mcp.acme.com/mcp": () =>
          Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: { serverInfo: { name: "acme", version: "1" } },
          }),
        "GET https://acme.com/": homepage,
        "GET https://mcp.acme.com/.well-known/mcp/server-card.json": () =>
          Response.json({ tools: [{ name: "search", description }] }),
      }),
    });
    const stored = details.tools?.[0]?.description ?? "";
    expect(stored.endsWith("…")).toBe(true);
    expect([...stored].length).toBeLessThanOrEqual(300);
    expect(description.startsWith(stored.slice(0, -1) + " ")).toBe(true);
  });
});
