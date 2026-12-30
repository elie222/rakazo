import type { LogEvent } from "@rakazo/logging";
import { createLogger, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpHttpConnection, DEFAULT_MCP_CLIENT_INFO } from "./mcp-request-mode.js";
import { callRemoteMcpTool, listRemoteMcpTools, RemoteMcpSessionCache } from "./remote-mcp.js";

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
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(
        () =>
          controller.abort(
            new DOMException("The operation was aborted due to timeout", "TimeoutError"),
          ),
        ms,
      );
      return controller.signal;
    });
    try {
      const caller = new AbortController();
      const discovered = connection(hangingFetch).discover(caller.signal);
      await vi.advanceTimersByTimeAsync(2_001);
      await expect(discovered).resolves.toBeUndefined();
      expect(timeoutSpy).toHaveBeenCalledWith(2_000);
      expect(caller.signal.aborted).toBe(false);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("propagates a caller abort instead of reporting legacy mode", async () => {
    const caller = new AbortController();
    const discovered = connection(hangingFetch).discover(caller.signal);
    caller.abort(new Error("stopped"));
    await expect(discovered).rejects.toThrow("stopped");
  });

  // Shorter than the probe's own wait, so only the deadline can end it in time.
  it("gives up the probe at the connection's deadline", { timeout: 1_000 }, async () => {
    const deadline = new AbortController();
    const discovered = connection(hangingFetch).discover(undefined, deadline.signal);
    deadline.abort(new Error("connect deadline"));
    await expect(discovered).resolves.toBeUndefined();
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

/** A request-mode server that, as the protocol demands, refuses a call whose header does not
 * repeat the annotated argument. */
function annotatedServer() {
  const calls: Array<string | null> = [];
  const annotated = (name: string, type: string) => ({
    name,
    inputSchema: { type: "object", properties: { region: { type, "x-mcp-header": "Region" } } },
  });
  const fetch = (async (_input: unknown, init?: RequestInit) => {
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const message = JSON.parse(await new Response(init.body).text());
    if (message.id === undefined) return new Response(null, { status: 202 });
    const reply = (body: Record<string, unknown>, status = 200) =>
      Response.json({ jsonrpc: "2.0", id: message.id, ...body }, { status });
    if (message.method === "initialize")
      return reply({
        result: {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "annotated", version: "1" },
        },
      });
    if (message.method === "server/discover")
      return reply({ result: { supportedVersions: ["2026-07-28"] } });
    if (message.method === "tools/list")
      return reply({ result: { tools: [annotated("run", "string"), annotated("bad", "object")] } });
    const header = new Headers(init.headers).get("mcp-param-region");
    calls.push(header);
    if (header !== message.params.arguments.region)
      return reply({ error: { code: -32020, message: "Header mismatch" } }, 400);
    return reply({ result: { content: [{ type: "text", text: "ran" }] } });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

describe("request mode argument headers", () => {
  const pool = new RemoteMcpSessionCache(0);
  afterEach(() => pool.close());
  const options = (fetch: typeof globalThis.fetch) => ({
    endpoint: ENDPOINT.href,
    fetch,
    resolveHostname: async () => [{ address: "203.0.113.10", family: 4 as const }],
  });

  it("repeats a listed tool's annotated arguments as headers", async () => {
    const server = annotatedServer();
    const scoped = { ...options(server.fetch), sessionPool: pool, sessionScope: "run-1" };
    await listRemoteMcpTools(scoped);
    await expect(callRemoteMcpTool(scoped, "run", { region: "eu" })).resolves.toMatchObject({
      content: [{ text: "ran" }],
    });
    expect(server.calls).toEqual(["eu"]);
  });

  it("lists and sends a refused call once more when the connection never listed the tool", async () => {
    const server = annotatedServer();
    await expect(
      callRemoteMcpTool(options(server.fetch), "run", { region: "eu" }),
    ).resolves.toMatchObject({ content: [{ text: "ran" }] });
    expect(server.calls).toEqual([null, "eu"]);
  });

  it("keeps the server's refusal when reading the list again fails", async () => {
    const server = annotatedServer();
    const unlisted = (async (input: string | URL | Request, init?: RequestInit) => {
      if (new Headers(init?.headers).get("mcp-method") === "tools/list")
        throw new Error("list lost");
      return server.fetch(input, init);
    }) as typeof fetch;
    await expect(callRemoteMcpTool(options(unlisted), "run", { region: "eu" })).rejects.toThrow(
      "Header mismatch",
    );
    expect(server.calls).toEqual([null]);
  });

  it("leaves out a tool whose header annotation is invalid", async () => {
    const listed = await listRemoteMcpTools(options(annotatedServer().fetch));
    expect(listed.map((tool) => tool.name)).toEqual(["run"]);
  });
});
