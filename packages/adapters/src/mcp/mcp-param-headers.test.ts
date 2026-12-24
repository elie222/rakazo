import { expect, it } from "vitest";
import { mcpArgumentHeaders, mcpHeaderParams } from "./mcp-param-headers.js";

it("rejects schemas that advertise too many routing headers", () => {
  const properties = Object.fromEntries(
    Array.from({ length: 33 }, (_, index) => [
      `field${index}`,
      { type: "string", "x-mcp-header": `Field${index}` },
    ]),
  );
  expect(mcpHeaderParams({ type: "object", properties })).toBeNull();
});

it("checks routing header size after encoding the filter value", () => {
  const params = mcpHeaderParams({
    type: "object",
    properties: { region: { type: "string", "x-mcp-header": "Region" } },
  });

  expect(mcpArgumentHeaders(params!, { region: "界".repeat(1100) })).toBeNull();
});
