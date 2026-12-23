import type { AdapterContext, ConnectorEvent, ConnectorProvider } from "@rakazo/adapter-kit";
import { connectorToolRequiresApproval } from "@rakazo/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HostComputerRequest } from "../../computers/host/host-computer-protocol.js";
import type { UserDeviceGateway } from "../../computers/host/user-device-protocol.js";
import { ConnectorRegistry } from "../../integrations/connector-registry.js";
import { lazyCatalogTools } from "../../tools/lazy-tool-catalog.js";
import { localMcpFixture } from "./local-mcp.test-support.js";
import { LocalMcpConnector } from "./local-mcp-connector.js";
import type { LocalMcpHost } from "./local-mcp-host.js";

let fixture: Awaited<ReturnType<typeof localMcpFixture>>;
let host: LocalMcpHost;
let online: boolean;
let requests: HostComputerRequest[];
let policy: { restrictTools: boolean; allowedTools: string[] } | null;

const owner: AdapterContext = {
  operationId: "run-1",
  traceId: "run-1",
  spaceId: "space-1",
  userId: "user-1",
  botId: "bot-1",
  runId: "run-1",
  ownerChat: { threadId: "thread-1" },
  signal: new AbortController().signal,
};

/** The paired computer, reached the way the gateway reaches it. */
const devices: UserDeviceGateway = {
  connected: async () => null,
  pairedSince: async () => new Date(0),
  list: async () => [
    { deviceId: "device-1", name: "Laptop", platform: "darwin", connected: online, bound: online },
  ],
  async *request<T>(
    userId: string,
    request: HostComputerRequest,
    signal: AbortSignal,
  ): AsyncIterable<T> {
    if (!online) throw new Error("offline");
    if (userId !== "user-1" || request.method !== "localMcp") throw new Error("unexpected request");
    requests.push(request);
    yield (await host.handle({ ...request.scope, botId: request.botId }, request.operation, {
      runId: request.runId,
      signal,
    })) as T;
  },
};

/** A remote source with a tool of the same name, to prove calls never cross over. */
const remote: ConnectorProvider = {
  describe: () => ({
    id: "mcp",
    contractVersion: "1",
    adapterVersion: "1",
    capabilities: { discover: true, oauth: false, secretsBrokered: true },
  }),
  discoverTools: async () => lazyCatalogTools("connectors", "mcp", "MCP", []),
  async *execute(call) {
    yield { type: "result", data: { remote: call.tool } };
  },
};

function registry() {
  const local = new LocalMcpConnector({
    spacePolicy: { findUnique: async () => policy },
    space: { findUniqueOrThrow: async () => ({ organization: { allowPersonalMcp: true } }) },
  } as never);
  local.useDevices(devices);
  return new ConnectorRegistry([remote, local]);
}

async function run(
  connector: ConnectorRegistry,
  tool: string,
  args: Record<string, unknown>,
  context = owner,
) {
  const listed = await connector.discoverTools(context);
  const call = {
    tool,
    args,
    executionId: "call-1",
    route: listed.find(({ name }) => name === tool)?.route,
  };
  if (!call.route) throw new Error(`${tool} is not listed`);
  const resolved = await connector.resolveCall(call, context);
  const events: ConnectorEvent[] = [];
  for await (const event of connector.execute(resolved?.call ?? call, context)) events.push(event);
  return events[0]!;
}

beforeEach(async () => {
  fixture = await localMcpFixture();
  await fixture.writeConfig({ search: fixture.entry() });
  host = fixture.host();
  await host.handle(
    { spaceId: "space-1", threadId: "thread-1", botId: "bot-1" },
    { kind: "import" },
    { signal: owner.signal },
  );
  online = true;
  requests = [];
  policy = null;
});
afterEach(() => fixture.close());

describe("local MCP beside other sources", () => {
  it("searches, loads and runs tools in one session through the shared catalog", async () => {
    const connector = registry();
    const names = (await connector.discoverTools(owner)).map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining(["connectors_search_tools", "local_mcp_search_tools"]),
    );
    const found = await run(connector, "local_mcp_search_tools", { query: "open item" });
    const [hit] = (found as { data: { tools: Array<{ id: string; name: string }> } }).data.tools;
    const loaded = await run(connector, "local_mcp_load_tool", { id: hit!.id });
    expect(loaded).toMatchObject({ data: { inputSchema: { required: ["title"] } } });

    const opened = await run(connector, "local_mcp_execute_tool", {
      id: hit!.id,
      arguments: { title: "synthetic" },
    });
    expect(opened).toMatchObject({ data: { content: [{ text: "item-1" }] } });
    const read = hit!.id.replace("open_item", "read_item");
    expect(
      await run(connector, "local_mcp_execute_tool", { id: read, arguments: { handle: "item-1" } }),
    ).toMatchObject({ data: { content: [{ text: "synthetic" }] } });
    expect(await run(connector, "connectors_execute_tool", { id: hit!.id })).toEqual({
      type: "result",
      data: { remote: "__catalog_execute" },
    });
    // The computer is told which approved server to use, never what to run.
    expect(JSON.stringify(requests)).not.toMatch(/command|env|cwd|path/i);
  });

  it("asks for every tool that does not declare itself a read, whatever its server is called", async () => {
    const connector = registry();
    const route = { connectorId: "local-mcp", toolName: "__catalog_execute" };
    const asks = async (id: string, args: Record<string, unknown>) => {
      const resolved = await connector.resolveCall(
        { tool: "local_mcp_execute_tool", route, executionId: "x", args: { id, arguments: args } },
        owner,
      );
      return connectorToolRequiresApproval(resolved!.tool.name, resolved!.tool.readOnly);
    };
    expect(await asks("search:open_item", { title: "x" })).toBe(true);
    expect(await asks("search:crash", {})).toBe(true);
    expect(await asks("search:read_item", { handle: "x" })).toBe(false);
  });

  it("keeps its tools listed while the computer is offline but refuses to run them", async () => {
    const connector = registry();
    const before = await connector.discoverTools(owner);
    online = false;
    expect(await connector.discoverTools(owner)).toEqual(before);
    await expect(
      run(connector, "local_mcp_execute_tool", {
        id: "search:open_item",
        arguments: { title: "x" },
      }),
    ).rejects.toThrow("offline");
    // The other source is unaffected.
    expect(await run(connector, "connectors_search_tools", {})).toMatchObject({ type: "result" });
  });

  it.each([
    ["a run its owner did not start", { ...owner, ownerChat: undefined }, null],
    ["a space that limits tools", owner, { restrictTools: true, allowedTools: [] }],
  ])("offers nothing to %s", async (_label, context, spacePolicy) => {
    policy = spacePolicy;
    const connector = registry();
    const tools = await connector.discoverTools(context);
    expect(tools.some((tool) => tool.route?.connectorId === "local-mcp")).toBe(false);
    const [server] = await host.servers();
    const events: ConnectorEvent[] = [];
    for await (const event of connector.execute(
      {
        tool: "open_item",
        args: { title: "x" },
        executionId: "call-1",
        route: {
          connectorId: "local-mcp",
          resourceId: `device-1.${server!.id}`,
          toolName: "open_item",
        },
      },
      context,
    ))
      events.push(event);
    expect(events).toEqual([{ type: "error", message: "Not available in this run." }]);
    expect(requests).toEqual([]);
  });
});
