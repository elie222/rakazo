import type { LogEvent } from "@rakazo/logging";
import { createLogger, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpHttpConnection, DEFAULT_MCP_CLIENT_INFO } from "./mcp-request-mode.js";

const ENDPOINT = new URL("https://mcp.example.test/mcp");

function connection(fetch: typeof globalThis.fetch) {
  return createMcpHttpConnection(ENDPOINT, fetch, {}, DEFAULT_MCP_CLIENT_INFO, {});
}

const hangingFetch = ((_input: unknown, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  })) as unknown as typeof globalThis.fetch;

describe("request mode discovery", () => {
  afterEach(() => {
    vi.useRealTimers();
    installLogger(createLogger({ service: "rakazo", level: "off", sinks: [] }));
  });

  it("falls back to the legacy mode when the probe times out, leaving the caller's signal alone", async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const discovered = connection(hangingFetch).discover(caller.signal);
    await vi.advanceTimersByTimeAsync(2_001);
    await expect(discovered).resolves.toBeUndefined();
    expect(caller.signal.aborted).toBe(false);
  });

  it("propagates a caller abort instead of reporting legacy mode", async () => {
    const caller = new AbortController();
    const discovered = connection(hangingFetch).discover(caller.signal);
    caller.abort(new Error("stopped"));
    await expect(discovered).rejects.toThrow("stopped");
  });

  it("logs the mode without the endpoint or the user", async () => {
    const events: LogEvent[] = [];
    const logger = createLogger({
      service: "rakazo",
      level: "info",
      sinks: [{ write: (event) => void events.push(event) }],
    });
    installLogger(logger);
    const notFound = (async () => new Response(null, { status: 404 })) as typeof fetch;
    await logger.withContext({ "user.id": "user-1" }, () => connection(notFound).discover());
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).not.toMatch(/user-1|mcp\.example\.test/);
  });
});
