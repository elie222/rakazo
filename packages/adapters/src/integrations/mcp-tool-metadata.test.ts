import { expect, it } from "vitest";
import { mcpToolFields } from "./mcp-tool-metadata.js";

it("leaves the tool lists of installed and Pipedream connectors without a file argument", () => {
  const inputSchema = { type: "object" as const, properties: { content: { type: "string" } } };
  expect(mcpToolFields({ name: "write", inputSchema }).inputSchema).toBe(inputSchema);
});
