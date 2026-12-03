import { expect, it } from "vitest";
import { eventArgumentHeaders, eventHeaderParams } from "./event-headers.js";

it("rejects schemas that advertise too many routing headers", () => {
  const properties = Object.fromEntries(
    Array.from({ length: 33 }, (_, index) => [
      `field${index}`,
      { type: "string", "x-mcp-header": `Field${index}` },
    ]),
  );
  expect(eventHeaderParams({ type: "object", properties })).toBeNull();
});

it("checks routing header size after encoding the filter value", () => {
  const params = eventHeaderParams({
    type: "object",
    properties: { region: { type: "string", "x-mcp-header": "Region" } },
  });

  expect(eventArgumentHeaders(params!, { region: "界".repeat(1100) })).toBeNull();
});
