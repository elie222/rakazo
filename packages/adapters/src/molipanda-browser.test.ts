import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { createBrowserProvider, resolveBrowserProviderKind } from "./browser-provider-factory.js";
import { MolipandaBrowserProvider, parseMolipandaTree } from "./molipanda-browser.js";

function makeContext(): AdapterContext {
  return {
    signal: new AbortController().signal,
    requestId: "req-1",
    trace: {
      span: async (_name: string, fn: () => unknown) => fn(),
    },
  } as unknown as AdapterContext;
}

const COMPUTER: ComputerRef = {
  id: "comp-1",
  botId: "bot-1",
  kind: "docker",
  providerRef: "comp-1",
};

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

describe("parseMolipandaTree", () => {
  it("extracts element refs, roles, names, and values from MoliPanda tree lines", () => {
    const nodes = parseMolipandaTree(
      [
        '[@1] <a> "Learn more" -> https://iana.org/help/example-domains',
        '[@2] <input type="email"> "Email" value="user@example.com"',
        '[@3] <button> "Sign in"',
      ].join("\n"),
    );
    expect(nodes).toEqual([
      { ref: "@1", role: "a", name: "Learn more" },
      { ref: "@2", role: "input", name: "Email", value: "user@example.com" },
      { ref: "@3", role: "button", name: "Sign in" },
    ]);
  });
});

describe("MolipandaBrowserProvider", () => {
  it("resolves BROWSER_PROVIDER=molipanda and MOLIPANDA_URL via factory", () => {
    expect(resolveBrowserProviderKind({ BROWSER_PROVIDER: "molipanda" })).toBe("molipanda");
    expect(resolveBrowserProviderKind({ MOLIPANDA_URL: "http://172.19.0.1:8765" })).toBe(
      "molipanda",
    );
    expect(createBrowserProvider("molipanda").describe()).toMatchObject({
      id: "molipanda",
      capabilities: { page: true, refs: true, keyless: true },
    });
  });

  it("initializes an MCP session, navigates, snapshots, acts, and closes cleanly", async () => {
    const calls: Array<{ method: string; rpcMethod?: string; toolName?: string; sid?: string }> =
      [];
    const fetchFn: typeof fetch = async (_url, init) => {
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const sid = headers.get("mcp-session-id") ?? undefined;
      if (method === "DELETE") {
        calls.push({ method, sid });
        return new Response(null, { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      calls.push({ method, rpcMethod: body.method, toolName: body.params?.name, sid });

      if (body.method === "initialize") {
        return jsonResponse(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: { serverInfo: { name: "molipanda", version: "0.4.7" } },
          },
          200,
          { "Mcp-Session-Id": "sess-1" },
        );
      }
      if (body.params?.name === "goto") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: true,
                  url: "https://example.com/",
                  title: "Example Domain",
                }),
              },
            ],
            isError: false,
          },
        });
      }
      if (body.params?.name === "fast_page_data") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  url: "https://example.com/",
                  title: "Example Domain",
                  interactive_tree: '[@1] <a> "Learn more" -> https://iana.org',
                  bounded_text: "Example Domain text body",
                }),
              },
            ],
            isError: false,
          },
        });
      }
      if (body.params?.name === "click") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: '{"ok":true}' }], isError: false },
        });
      }
      return jsonResponse({ error: { message: "unexpected" } }, 500);
    };

    const provider = new MolipandaBrowserProvider({
      baseUrl: "http://127.0.0.1:8765",
      fetchFn,
    });
    const ctx = makeContext();

    const nav = await provider.navigate(COMPUTER, { url: "https://example.com" }, ctx);
    expect(nav.error).toBeUndefined();
    expect(nav.title).toBe("Example Domain");
    expect(nav.elements).toEqual([{ ref: "@1", role: "a", name: "Learn more" }]);

    const snap = await provider.snapshot(COMPUTER, { query: "learn" }, ctx);
    expect(snap.elements).toHaveLength(1);

    const acted = await provider.act(COMPUTER, { actions: [{ kind: "click", ref: "@1" }] }, ctx);
    expect(acted.ok).toBe(true);
    expect(acted.completed).toBe(1);

    await provider.stopSession(COMPUTER, ctx);
    expect(calls.some((c) => c.method === "DELETE" && c.sid === "sess-1")).toBe(true);
  });

  it("reports an error without falling back to computer_act when MoliPanda is unreachable", async () => {
    const fetchFn: typeof fetch = async () => {
      throw new Error("ECONNREFUSED");
    };
    const provider = new MolipandaBrowserProvider({ fetchFn });
    const nav = await provider.navigate(COMPUTER, { url: "https://example.com" }, makeContext());
    expect(nav.error).toContain("ECONNREFUSED");
  });
});
