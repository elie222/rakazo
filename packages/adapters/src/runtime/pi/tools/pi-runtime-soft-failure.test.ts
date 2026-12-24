import type { ConnectorTool } from "@rakazo/adapter-kit";
import { expect, it } from "vitest";
import { toAgentTools } from "./pi-runtime-tools.js";
import { hostFor } from "./tool-host.fixture.js";

const lookup: ConnectorTool = {
  name: "lookup_order",
  description: "Look up an order",
  inputSchema: { type: "object", properties: {} },
  route: { connectorId: "example", toolName: "lookup_order" },
};

async function call(output: unknown) {
  const tools = toAgentTools(
    [lookup],
    hostFor(async () => output),
  );
  return tools.find((tool) => tool.name === lookup.name)!.execute("call", {});
}

it.each([
  ["an error field", { error: "Order not found" }],
  ["MCP isError", { isError: true, content: [{ type: "text", text: "Order not found" }] }],
])("shows a tool that returns %s as a failed call", async (_case, output) => {
  expect((await call(output)).isError).toBe(true);
});

it("leaves a successful result unmarked", async () => {
  expect((await call({ ok: true, error: null })).isError).toBeUndefined();
});
