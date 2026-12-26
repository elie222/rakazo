import { describe, expect, it, vi } from "vitest";
import { forgetMnemosyne, probeMnemosyne, recallMnemosyne } from "./mnemosyne-client.js";

const TOKEN = "mnemosyne_test_token";
const CONFIG = { endpoint: "http://127.0.0.1:8080/mcp", token: TOKEN };

type Rpc = { id?: number; method: string; params?: { cursor?: string } };

/** Minimal Streamable HTTP MCP server over the fetch seam. */
function fakeMnemosyneFetch(handle: (rpc: Rpc) => unknown) {
  return vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method !== "POST") return new Response(null, { status: method === "DELETE" ? 200 : 405 });
    const rpc = JSON.parse(String(init?.body)) as Rpc;
    const headers = { "content-type": "application/json", "mcp-session-id": "session-1" };
    if (rpc.id === undefined) return new Response(null, { status: 202, headers });
    const result =
      rpc.method === "initialize"
        ? {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "mnemosyne", version: "test" },
          }
        : handle(rpc);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }), { headers });
  });
}

const text = (payload: unknown, isError = false) => ({
  content: [
    { type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) },
  ],
  isError,
});

const tool = (name: string) => ({ name, inputSchema: { type: "object" as const } });

describe("probeMnemosyne", () => {
  it("finds a required tool on a later tools/list page", async () => {
    const fetch = fakeMnemosyneFetch((rpc) =>
      rpc.params?.cursor === "p2"
        ? { tools: [tool("mnemosyne_forget")] }
        : {
            tools: [tool("mnemosyne_recall"), tool("mnemosyne_remember")],
            nextCursor: "p2",
          },
    );
    expect(await probeMnemosyne(CONFIG, undefined, { fetch })).toEqual({
      ok: true,
      value: undefined,
    });
  });

  it("reports the missing tool once the pages run out", async () => {
    const fetch = fakeMnemosyneFetch(() => ({ tools: [tool("mnemosyne_recall")] }));
    const result = await probeMnemosyne(CONFIG, undefined, { fetch });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('no "mnemosyne_remember" tool');
  });
});

describe("recallMnemosyne", () => {
  it("fails on a reply without a results list, but keeps a real empty list", async () => {
    const empty = fakeMnemosyneFetch(() => ({ content: [] }));
    const failed = await recallMnemosyne(CONFIG, "tea", "bank", 5, { network: { fetch: empty } });
    expect(failed.ok).toBe(false);
    const none = fakeMnemosyneFetch(() => text({ results: [] }));
    expect(await recallMnemosyne(CONFIG, "tea", "bank", 5, { network: { fetch: none } })).toEqual({
      ok: true,
      value: [],
    });
  });
});

describe("forgetMnemosyne", () => {
  it("redacts credentials from an unexpected reply", async () => {
    const fetch = fakeMnemosyneFetch(() => text({ error: `denied for ${TOKEN}` }));
    const result = await forgetMnemosyne(CONFIG, "m1", "bank", { network: { fetch } });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/^Mnemosyne forget failed: /);
      expect(result.error).not.toContain(TOKEN);
    }
  });
});
