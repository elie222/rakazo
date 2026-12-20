import { expect, it } from "vitest";
import { selectBuiltinToolsForRun } from "../../../runs/tools/run-tool-selection.js";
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
