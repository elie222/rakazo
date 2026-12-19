import { describe, expect, it, vi } from "vitest";
import { withSerenityClient } from "./mcp-memory-endpoint.js";

const LOOPBACK = { endpoint: "http://127.0.0.1:8787/mcp", token: "" };

describe("memory MCP transport", () => {
  it("fails a reply larger than the MCP response limit instead of buffering it", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    let sent = 0;
    const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent++ < 40) controller.enqueue(chunk);
          else controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "application/json" } });
    });
    await expect(
      withSerenityClient(LOOPBACK, undefined, async () => "unreachable", { fetch }),
    ).rejects.toThrow(/exceeds 16 MB/);
    expect(sent).toBeLessThan(40);
  });

  it("refuses link-local endpoints, literal or resolved, while allowing LAN addresses", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 405 }));
    const run = async () => "ran";
    await expect(
      withSerenityClient({ endpoint: "https://169.254.10.20/mcp", token: "" }, undefined, run, {
        fetch,
      }),
    ).rejects.toThrow(/blocked address/);
    await expect(
      withSerenityClient({ endpoint: "https://[fe80::1]/mcp", token: "" }, undefined, run, {
        fetch,
      }),
    ).rejects.toThrow(/blocked address/);
    await expect(
      withSerenityClient(
        { endpoint: "https://memory.lan.test/mcp", token: "", endpointTrust: "private" },
        undefined,
        run,
        { fetch, resolveHostname: async () => [{ address: "169.254.10.20", family: 4 as const }] },
      ),
    ).rejects.toThrow(/blocked address/);
    expect(fetch).not.toHaveBeenCalled();
  });
});
