import { expect, it } from "vitest";
import { mcpPermissionTools } from "./mcp-tool-permissions.js";

it("offers no setting for a continuation, which asks every time", () => {
  const server = { slug: "tracker" };
  const tools = mcpPermissionTools(server, [
    { name: "list_issues", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
    { name: "resume", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  ]);

  expect(tools).toEqual([
    {
      name: "list_issues",
      description: "list_issues",
      readOnly: true,
      approvalKey: "mcp__tracker__list_issues",
    },
  ]);
});

it("omits an Executor batch wrapper whose approvals belong to its individual actions", () => {
  const tools = mcpPermissionTools(
    { slug: "tracker" },
    [{ name: "call", inputSchema: { type: "object", properties: { calls: { type: "array" } } } }],
    "executor",
  );

  expect(tools).toEqual([]);
});
