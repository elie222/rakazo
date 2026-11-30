import type { ConnectorEvent } from "@rakazo/adapter-kit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";
import { connectorTool, integrationTools } from "./run-tools-integrations.js";

const executed: Array<{ withApp?: boolean }> = [];
const publishMessage = vi.fn(async (..._args: unknown[]) => null);
const storeMcpAppHtml = vi.fn(async (..._args: unknown[]) => "artifact-app");
const gmail = { connectorId: "fake", slug: "gmail", name: "Gmail" };
const connectApp = vi.fn(async (...args: unknown[]) => {
  await (args[6] as { onCard?: (app: typeof gmail) => Promise<void> }).onCard?.(gmail);
  return { status: "pending" };
});
const holdRoutineForApp = vi.fn(async (..._args: unknown[]) => undefined);

vi.mock("../assembly/run-messages.js", () => ({
  publishMessage: (...args: unknown[]) => publishMessage(...args),
}));
vi.mock("../../integrations/connect-app.js", () => ({
  connectApp: (...args: unknown[]) => connectApp(...args),
}));
vi.mock("../../routines/routine-reconnect.js", () => ({
  holdRoutineForApp: (...args: unknown[]) => holdRoutineForApp(...args),
}));
vi.mock("../lifecycle/run-progress.js", () => ({
  flushProgress: async () => undefined,
  publishMidTurnNarration: async () => undefined,
  showNarrationStatus: async () => undefined,
}));
vi.mock("../../storage/thread-artifacts.js", () => ({
  storeMcpAppHtml: (...args: unknown[]) => storeMcpAppHtml(...args),
}));

function setup(events: ConnectorEvent[], artifacts: unknown = {}, secrets: string[] = []) {
  const ctx = {
    deps: {
      prisma: {},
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
};

describe("connector tool with an MCP app", () => {
  beforeEach(() => {
    publishMessage.mockClear();
    storeMcpAppHtml.mockClear();
  });

  it("posts the app as a card with the call's arguments and result", async () => {
    const result = { content: [{ type: "text", text: "Sunny" }], structuredContent: { high: 23 } };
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
        toolResult: result,
        csp: app.csp,
      },
    ]);
  });

  it("keeps secrets revealed in the run out of the card", async () => {
    const secret = "sk-live-revealed-value";
    const { ctx, call } = setup(
      [
        { type: "result", data: { content: [{ type: "text", text: `token ${secret}` }] } },
        { type: "app", app: { ...app, html: `<p>${secret}</p>` } },
      ],
      {},
      [secret],
    );
    (call as { args: Record<string, unknown> }).args = { city: "Lisbon", key: secret };

    await connectorTool(ctx, call);

    const blocks = publishMessage.mock.calls[0]?.[3];
    expect(JSON.stringify(blocks)).not.toContain(secret);
    expect(JSON.stringify(storeMcpAppHtml.mock.calls[0]?.[1])).not.toContain(secret);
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
});

describe("connector tool refused for an expired sign-in", () => {
  const refusal: ConnectorEvent = {
    type: "error",
    message: "The gmail connection is no longer active. Ask the user to reconnect gmail.",
    reconnect: "gmail",
  };
  beforeEach(() => {
    connectApp.mockClear();
    holdRoutineForApp.mockClear();
  });

  it("posts the app's reconnect card and leaves the result as it is", async () => {
    const { ctx, call } = setup([refusal]);
    expect(await connectorTool(ctx, call)).toEqual({ error: refusal.message });
    expect(connectApp).toHaveBeenCalledExactlyOnceWith(
      ctx.deps,
      [],
      ctx.context,
      ctx.run,
      "gmail",
      "effect-1:reconnect",
      { onCard: undefined, acrossRuns: true },
    );
  });

  it("rechecks a refused shared account in its own provider and organization, without a hold", async () => {
    const { ctx, call } = setup([refusal]);
    const personal = {
      id: "mine",
      connectorId: "composio",
      externalId: "gmail",
      displayName: "Gmail",
    };
    const shared = { ...personal, id: "team", organizationId: "org-1" };
    const composio = { describe: () => ({ id: "composio" }) };
    const pipedream = { describe: () => ({ id: "pipedream" }) };
    Object.assign(ctx.deps, { connectors: { managedProviders: () => [pipedream, composio] } });
    Object.assign(ctx.run, { routineId: "routine-1" });
    Object.assign(ctx, { context: { connectedConnections: [personal, shared] } });
    Object.assign(call.connectorCall, {
      route: { connectorId: "composio", toolName: "x", connectionId: "team" },
    });
    await connectorTool(ctx, call);
    const [, providers, context, , , , options] = connectApp.mock.calls[0]!;
    expect(providers).toEqual([composio]);
    expect(context).toEqual({ organizationId: "org-1", connectedConnections: [shared] });
    expect(options).toEqual({ acrossRuns: true });
  });

  it("rechecks a refused personal sign-in only in the provider that refused it", async () => {
    const { ctx, call } = setup([refusal]);
    const composio = { describe: () => ({ id: "composio" }) };
    const pipedream = { describe: () => ({ id: "pipedream" }) };
    Object.assign(ctx.deps, { connectors: { managedProviders: () => [pipedream, composio] } });
    Object.assign(call.connectorCall, { route: { connectorId: "composio", toolName: "x" } });
    await connectorTool(ctx, call);
    const [, providers, context] = connectApp.mock.calls[0]!;
    expect(providers).toEqual([composio]);
    expect(context).toBe(ctx.context);
  });

  it("holds the owner's routine for the app the card shows, as connect_app does", async () => {
    const { ctx, call } = setup([refusal]);
    Object.assign(ctx.run, { routineId: "routine-1" });
    Object.assign(ctx, { runId: "run-1" });
    await connectorTool(ctx, call);
    await integrationTools.connect_app!(ctx, {
      ...call,
      args: { app: "gmail" },
      executionId: "e2",
    });
    const held = [
      ctx.deps,
      expect.objectContaining({ routineId: "routine-1", userId: "user-1" }),
      gmail,
    ];
    expect(holdRoutineForApp.mock.calls).toEqual([held, held]);
  });

  it("posts the card for a result that says the sign-in expired, leaving the result as it is", async () => {
    const data = { content: [{ type: "text", text: "expired" }], isError: true };
    const { ctx, call } = setup([{ type: "result", data, reconnect: "gmail" }]);
    expect(await connectorTool(ctx, call)).toEqual(data);
    expect(connectApp).toHaveBeenCalledExactlyOnceWith(
      ctx.deps,
      [],
      ctx.context,
      ctx.run,
      "gmail",
      "effect-1:reconnect",
      { onCard: undefined, acrossRuns: true },
    );
  });

  it("posts no card in background work", async () => {
    const { ctx, call } = setup([refusal]);
    (ctx.run as { trigger: string }).trigger = "tickets";
    await connectorTool(ctx, call);
    expect(connectApp).not.toHaveBeenCalled();
  });

  it("posts no card for a refusal that names no app", async () => {
    const { ctx, call } = setup([{ type: "error", message: "Rate limit reached." }]);
    await connectorTool(ctx, call);
    expect(connectApp).not.toHaveBeenCalled();
  });
});
