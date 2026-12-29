import { describe, expect, it } from "vitest";
import { parseAgentDocument } from "./document.js";

describe("parseAgentDocument", () => {
  it("does not close an outer code fence on a nested fence opener with an info string", () => {
    const doc = [
      "# Name",
      "Helper",
      "",
      "# Instructions",
      "````markdown",
      "````json",
      "# Memory",
      "- should stay inside instructions",
      "````",
    ].join("\n");

    const parsed = parseAgentDocument(doc);
    expect(parsed.instructions[0]?.content).toContain("# Memory");
    expect(parsed.memory).toEqual([]);
  });
});
