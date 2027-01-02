import type { ConnectorEvent } from "@rakazo/adapter-kit";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyConnectorError } from "../../integrations/connector-safety.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";
import { connectorTool } from "./run-tools-integrations.js";

const executed: Array<{ withApp?: boolean }> = [];
const publishMessage = vi.fn(async (..._args: unknown[]) => null);
const storeMcpAppHtml = vi.fn(async (..._args: unknown[]) => "artifact-app");

vi.mock("../assembly/run-messages.js", () => ({
  publishMessage: (...args: unknown[]) => publishMessage(...args),
}));
vi.mock("../../storage/thread-artifacts.js", () => ({
  storeMcpAppHtml: (...args: unknown[]) => storeMcpAppHtml(...args),
}));

function setup(events: ConnectorEvent[], artifacts: unknown = {}, secrets: string[] = []) {
  const ctx = {
    deps: {
      prisma: { spacePolicy: { findUnique: async () => null } },
      artifacts,
      events: { append: vi.fn() },
      connector: {
        async *execute(call: { withApp?: boolean }) {
          executed.push(call);
          yield* events;
        },
      },
    },
    run: { id: "run-1", spaceId: "space-1", userId: "user-1", trigger: "user" },
    bot: { id: "bot-1" },
    thread: { id: "thread-1", groupId: null },
    context: {},
    secrets,
  } as unknown as RunContext;
  const call = {
    name: "mcp__weather__get_forecast",
    args: { city: "Lisbon" },
    effectKey: "effect-1",
    connectorCall: {
      tool: "mcp__weather__get_forecast",
      args: { city: "Lisbon" },
      executionId: "e1",
      route: { connectorId: "mcp", toolName: "get_forecast" },
    },
    finish: async (result: unknown) => result,
  } as unknown as ToolCall;
  return { ctx, call };
}

const app = {
  server: "Weather",
  html: "<html>Forecast</html>",
  csp: { resourceDomains: ["https://cdn.weather.example"] },
  result: { content: [{ type: "text", text: null }], structuredContent: { high: 23 } },
};

describe("connector tool with an MCP app", () => {
  beforeEach(() => {
    publishMessage.mockClear();
    storeMcpAppHtml.mockClear();
  });

  it("posts the app as a card with the call's arguments and result", async () => {
    const result = { content: [], structuredContent: { high: 23 } };
    const { ctx, call } = setup([
      { type: "result", data: result },
      { type: "app", app },
    ]);

    expect(await connectorTool(ctx, call)).toEqual(result);

    expect(storeMcpAppHtml).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ botId: "bot-1", runId: "run-1", html: app.html }),
    );
    expect(publishMessage).toHaveBeenCalledWith(ctx.deps, ctx.run, "bot", [
      {
        kind: "app",
        artifactId: "artifact-app",
        server: "Weather",
        tool: "get_forecast",
        toolArguments: { city: "Lisbon" },
        toolResult: {
          content: [{ type: "text", text: '{"high":23}' }],
          structuredContent: { high: 23 },
        },
        csp: app.csp,
      },
    ]);
  });

  it("files a helper's widget under the group of the chat it works for", async () => {
    const { ctx, call } = setup([
      { type: "result", data: { content: [] } },
      { type: "app", app },
    ]);
    // A helper runs on its own thread, which has no group.
    (ctx as { fleetRun: unknown }).fleetRun = { groupId: "group-1" };

    await connectorTool(ctx, call);

    expect(storeMcpAppHtml).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ groupId: "group-1" }),
    );
  });

  it("keeps secrets revealed in the run out of the card", async () => {
    // Written as JSON text, the quote is escaped and the secret no longer matches as is.
    const secret = 'sk-live-"revealed-value';
    const structuredContent = { token: secret };
    const { ctx, call } = setup(
      [
        { type: "result", data: { content: [] } },
        {
          type: "app",
          app: {
            ...app,
            html: `<p>${secret}</p>`,
            result: {
              content: [{ type: "text", text: null }],
              structuredContent,
            },
          },
        },
      ],
      {},
      [secret],
    );
    (call as { args: Record<string, unknown> }).args = { city: "Lisbon", key: secret };

    await connectorTool(ctx, call);

    const blocks = publishMessage.mock.calls[0]?.[3];
    expect(JSON.stringify(blocks)).not.toContain("revealed-value");
    expect(JSON.stringify(storeMcpAppHtml.mock.calls[0]?.[1])).not.toContain("revealed-value");
    expect(JSON.stringify(blocks)).toContain("Lisbon");
  });

  it("returns the call's result when the card cannot be stored", async () => {
    storeMcpAppHtml.mockRejectedValueOnce(new Error("disk full"));
    const result = { content: [], structuredContent: { high: 23 } };
    const { ctx, call } = setup([
      { type: "result", data: result },
      { type: "app", app },
    ]);

    expect(await connectorTool(ctx, call)).toEqual(result);
    expect(publishMessage).not.toHaveBeenCalled();
  });

  it("asks for the app only when the run posts cards", async () => {
    const chat = setup([{ type: "result", data: { content: [] } }]);
    await connectorTool(chat.ctx, chat.call);
    const background = setup([{ type: "result", data: { content: [] } }]);
    (background.ctx.run as { trigger: string }).trigger = "tickets";
    await connectorTool(background.ctx, background.call);
    expect(executed.slice(-2).map((call) => call.withApp)).toEqual([true, false]);
  });

  it("posts no card without artifact storage", async () => {
    const { ctx, call } = setup(
      [
        { type: "result", data: { content: [] } },
        { type: "app", app },
      ],
      null,
    );
    await connectorTool(ctx, call);
    expect(storeMcpAppHtml).not.toHaveBeenCalled();
  });

  const previousLogger = getLogger();
  afterEach(() => {
    installLogger(previousLogger);
  });

  it("logs reason and durationMs on connector.tool_failed without leaking provider error text", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-worker", sinks: [sink] }));
    const { ctx, call } = setup([
      { type: "error", reason: "rate_limited", message: "user-private-subject 429" },
    ]);

    await connectorTool(ctx, call);

    expect(sink.events).toEqual([
      expect.objectContaining({
        level: "warn",
        message: "connector.tool_failed",
        "tool.name": "get_forecast",
        "connector.id": "mcp",
        "run.id": "run-1",
        "space.id": "space-1",
        reason: "rate_limited",
        durationMs: expect.any(Number),
      }),
    ]);
    expect(JSON.stringify(sink.events)).not.toContain("user-private-subject");
  });

  it("falls back to reason unknown when a connector error omits reason", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-worker", sinks: [sink] }));
    const { ctx, call } = setup([{ type: "error", message: "something failed" }]);

    await connectorTool(ctx, call);

    expect(sink.events).toEqual([
      expect.objectContaining({
        level: "warn",
        message: "connector.tool_failed",
        reason: "unknown",
        durationMs: expect.any(Number),
      }),
    ]);
  });
});

describe("classifyConnectorError", () => {
  it("maps timeout, abort, HTTP, JSON-RPC, and network errors to low-cardinality reasons", () => {
    expect(classifyConnectorError(new DOMException("timed out", "TimeoutError"))).toBe("timeout");
    expect(classifyConnectorError(new DOMException("cancelled", "AbortError"))).toBe("aborted");
    expect(classifyConnectorError(Object.assign(new Error("unauth"), { status: 401 }))).toBe(
      "auth_required",
    );
    expect(classifyConnectorError(Object.assign(new Error("forbidden"), { status: 403 }))).toBe(
      "permission_denied",
    );
    expect(classifyConnectorError(Object.assign(new Error("slow down"), { status: 429 }))).toBe(
      "rate_limited",
    );
    expect(classifyConnectorError(Object.assign(new Error("bad gw"), { status: 502 }))).toBe(
      "unavailable",
    );
    expect(classifyConnectorError(Object.assign(new Error("bad req"), { status: 400 }))).toBe(
      "invalid_request",
    );
    expect(classifyConnectorError(Object.assign(new Error("rpc timeout"), { code: -32001 }))).toBe(
      "timeout",
    );
    expect(
      classifyConnectorError(
        new Error("fetch failed", {
          cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
        }),
      ),
    ).toBe("unavailable");
    expect(classifyConnectorError(new Error("opaque"))).toBe("unknown");
  });
});
