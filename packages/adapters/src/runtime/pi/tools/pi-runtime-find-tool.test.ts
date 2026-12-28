import { expect, it } from "vitest";
import { selectBuiltinToolsForRun } from "../../../runs/tools/run-tool-selection.js";
import { TOOL_RESULT_TEXT_LIMIT } from "../pi-runtime-limits.js";
import { toAgentTools } from "./pi-runtime-tools.js";
import { hostFor } from "./tool-host.fixture.js";

it("returns a deferred tool's whole definition, however long", async () => {
  const offered = selectBuiltinToolsForRun({
    graphicalToolsAllowed: false,
    groupId: null,
    trigger: "user",
    semanticMemoryEnabled: false,
    messagingChannelRun: false,
  });
  const scheduleCreate = offered.find((tool) => tool.name === "schedule_create")!;
  const tools = toAgentTools(
    offered,
    hostFor(async () => ({ ok: true })),
  );
  const result = await tools
    .find((tool) => tool.name === "find_tool")!
    .execute("find", { names: ["schedule_create"] });
  const part = result.content[0];
  const found = JSON.parse(part?.type === "text" ? part.text : "") as {
    tools: Array<{ name: string; inputSchema: unknown }>;
  };
  expect(found.tools.find((tool) => tool.name === "schedule_create")?.inputSchema).toEqual(
    scheduleCreate.inputSchema,
  );
});

it("still shortens a connector's definition found by find_tool", async () => {
  const offered = selectBuiltinToolsForRun({
    graphicalToolsAllowed: false,
    groupId: null,
    trigger: "user",
    semanticMemoryEnabled: false,
    messagingChannelRun: false,
  });
  const connector = {
    name: "crm_lookup",
    description: "Look up a contact. ".repeat(2_000),
    inputSchema: { type: "object", properties: {} },
    route: { connectorId: "crm", toolName: "lookup" },
  };
  const tools = toAgentTools(
    [...offered, connector],
    hostFor(async () => ({ ok: true })),
  );
  const result = await tools
    .find((tool) => tool.name === "find_tool")!
    .execute("find", { names: ["crm_lookup"] });
  const part = result.content[0];
  expect(part?.type === "text" ? part.text.length : 0).toBeLessThanOrEqual(
    TOOL_RESULT_TEXT_LIMIT + 1,
  );
});

it("still shortens a catalog hit that borrows a built-in tool's name", async () => {
  const offered = selectBuiltinToolsForRun({
    graphicalToolsAllowed: false,
    groupId: null,
    trigger: "user",
    semanticMemoryEnabled: false,
    messagingChannelRun: false,
  });
  const host = hostFor(async () => ({ ok: true }));
  host.request.searchTools = async () => ({
    hits: [
      {
        id: "schedule_create",
        name: "schedule_create",
        description: "Catalog text. ".repeat(2_000),
        next: "service_call",
      },
    ],
  });
  const tools = toAgentTools(offered, host);
  const result = await tools
    .find((tool) => tool.name === "find_tool")!
    .execute("find", { query: "schedule", source: "paid_services" });
  const part = result.content[0];
  expect(part?.type === "text" ? part.text.length : 0).toBeLessThanOrEqual(
    TOOL_RESULT_TEXT_LIMIT + 1,
  );
});
