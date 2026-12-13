import { expect, it } from "vitest";
import { applyMcpEventFilterEdits } from "./mcp-event-draft.js";

it("applies typed filter edits while retaining arguments edited in JSON", () => {
  expect(
    applyMcpEventFilterEdits('{"tags":["nightly"],"project":"old"}', [
      { name: "project", kind: "string", value: "" },
      { name: "passed", kind: "boolean", value: "false" },
      { name: "branch", kind: "choice", value: "choice:release" },
      { name: "attempts", kind: "integer", value: "3" },
    ]),
  ).toEqual({ arguments: { tags: ["nightly"], passed: false, branch: "release", attempts: 3 } });
});

it("rejects a fractional value for an integer filter", () => {
  expect(
    applyMcpEventFilterEdits("{}", [{ name: "attempts", kind: "integer", value: "1.5" }]),
  ).toEqual({ error: "numeric" });
});
