import type { ConnectorEvent } from "@rakazo/adapter-kit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";
import { connectorTool, integrationTools } from "./run-tools-integrations.js";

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

  function reconnectSetup(events: ConnectorEvent[], providers?: unknown[]) {
    const { ctx, call } = setup(events);
    const cards: Array<{ blocks: unknown[]; clientNonce: string | null }> = [];
    const held: Array<Record<string, unknown>> = [];
    const defaultProvider = {
      describe: () => ({ id: "fake" }),
      catalog: vi.fn(async () => [
        { connectorId: "fake", slug: "gmail", name: "Gmail", logo: null, connected: false },
      ]),
    };
    const tx = {
      $executeRaw: async () => 1,
      $queryRaw: async () => [{ crons: ["0 8 * * *"] }],
      message: {
        findFirst: async () => null,
        findMany: async () => [],
        create: async ({ data }: { data: { blocks: unknown[]; clientNonce: string | null } }) => {
          cards.push(data);
          return { id: `m-${cards.length}`, seq: cards.length, ...data };
        },
      },
      thread: {
        update: async () => ({
          id: "thread-1",
          spaceId: "space-1",
          nextMessageSeq: cards.length + 1,
          nextEventSeq: cards.length + 1,
        }),
        findUnique: async () => ({ lastMessageSeq: cards.length }),
      },
      event: { create: async () => ({ id: `ev-${cards.length}`, seq: cards.length }) },
      spaceMember: { findMany: async () => [] },
      run: {
        count: async () => 0,
        findUnique: async () => ({ id: "run-1", status: "running", firstResponseAt: null }),
        updateMany: async () => ({ count: 0 }),
      },
      routine: {
        updateManyAndReturn: async ({ data }: { data: Record<string, unknown> }) => {
          held.push(data);
          return [{ id: "routine-1" }];
        },
      },
    };
    Object.assign(ctx.deps, {
      prisma: {
        spacePolicy: { findUnique: async () => null },
        space: { findFirst: async () => null },
        routine: { findUnique: async () => null },
        $transaction: (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
      },
      events: { append: vi.fn(), notify: vi.fn(async () => undefined) },
      jobs: { enqueueIn: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined) },
      connectors: { managedProviders: () => providers ?? [defaultProvider] },
    });
    Object.assign(ctx, {
      runId: "run-1",
      state: {
        reply: {
          pendingProgress: "",
          messageSegments: [],
          currentTextSegment: "",
          narrationSoFar: "",
        },
      },
    });
    return { ctx, call, cards, held };
  }

  it("posts the app's reconnect card and leaves the result as it is", async () => {
    const { ctx, call, cards } = reconnectSetup([refusal]);
    expect(await connectorTool(ctx, call)).toEqual({ error: refusal.message });
    expect(cards).toHaveLength(1);
    expect(cards[0]?.clientNonce).toBe("connect-app:effect-1:reconnect");
    expect(cards[0]?.blocks[0]).toMatchObject({ kind: "app_connect", provider: "gmail" });
  });

  it("rechecks a refused shared account in its own provider and organization, without a hold", async () => {
    const personal = {
      id: "mine",
      connectorId: "composio",
      externalId: "gmail",
      displayName: "Gmail",
    };
    const shared = { ...personal, id: "team", organizationId: "org-1", providerRef: "acc-1" };
    const composio = {
      describe: () => ({ id: "composio" }),
      catalog: vi.fn(async () => [
        { connectorId: "composio", slug: "gmail", name: "Gmail", logo: null, connected: true },
      ]),
      listConnectedRefs: vi.fn(async () => []),
    };
    const pipedream = {
      describe: () => ({ id: "pipedream" }),
      catalog: vi.fn(async () => []),
    };
    const { ctx, call, cards, held } = reconnectSetup([refusal], [pipedream, composio]);
    Object.assign(ctx.run, { routineId: "routine-1" });
    Object.assign(ctx, { context: { connectedConnections: [personal, shared] } });
    Object.assign(call.connectorCall, {
      route: { connectorId: "composio", toolName: "x", connectionId: "team" },
    });
    await connectorTool(ctx, call);
    expect(composio.catalog).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "org-1", connectedConnections: [shared] }),
      "gmail",
    );
    expect(pipedream.catalog).not.toHaveBeenCalled();
    expect(cards[0]?.blocks[0]).toMatchObject({
      kind: "app_connect",
      provider: "gmail",
      organizationConnectionId: "team",
    });
    expect(held).toEqual([]);
  });

  it("rechecks a refused personal sign-in only in the provider that refused it", async () => {
    const composio = {
      describe: () => ({ id: "composio" }),
      catalog: vi.fn(async () => [
        { connectorId: "composio", slug: "gmail", name: "Gmail", logo: null, connected: false },
      ]),
    };
    const pipedream = {
      describe: () => ({ id: "pipedream" }),
      catalog: vi.fn(async () => []),
    };
    const { ctx, call } = reconnectSetup([refusal], [pipedream, composio]);
    Object.assign(call.connectorCall, { route: { connectorId: "composio", toolName: "x" } });
    await connectorTool(ctx, call);
    expect(composio.catalog).toHaveBeenCalled();
    expect(pipedream.catalog).not.toHaveBeenCalled();
  });

  it("holds the owner's routine for the app the card shows, as connect_app does", async () => {
    const { ctx, call, held } = reconnectSetup([refusal]);
    Object.assign(ctx.run, { routineId: "routine-1" });
    await connectorTool(ctx, call);
    await integrationTools.connect_app!(ctx, {
      ...call,
      args: { app: "gmail" },
      executionId: "e2",
    });
    expect(held).toEqual([
      { reconnectApp: { connectorId: "fake", provider: "gmail", since: expect.any(String) } },
      { reconnectApp: { connectorId: "fake", provider: "gmail", since: expect.any(String) } },
    ]);
  });

  it("posts the card for a result that says the sign-in expired, leaving the result as it is", async () => {
    const data = { content: [{ type: "text", text: "expired" }], isError: true };
    const { ctx, call, cards } = reconnectSetup([{ type: "result", data, reconnect: "gmail" }]);
    expect(await connectorTool(ctx, call)).toEqual(data);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.clientNonce).toBe("connect-app:effect-1:reconnect");
  });

  it("posts no card in background work", async () => {
    const { ctx, call, cards } = reconnectSetup([refusal]);
    (ctx.run as { trigger: string }).trigger = "tickets";
    await connectorTool(ctx, call);
    expect(cards).toHaveLength(0);
  });

  it("posts no card for a refusal that names no app", async () => {
    const { ctx, call, cards } = reconnectSetup([
      { type: "error", message: "Rate limit reached." },
    ]);
    await connectorTool(ctx, call);
    expect(cards).toHaveLength(0);
  });
});
