import { describe, expect, it } from "vitest";
import { ToolResultRecovery } from "./tool-result-recovery.js";

describe("connector result retention limits", () => {
  it("counts the per-result limit in UTF-8 bytes", () => {
    const recovery = new ToolResultRecovery();
    recovery.retain("large", "🧪".repeat(250_001), []);
    expect(recovery.notice("large")).toBeUndefined();
  });

  it("keeps outstanding references when the attempt reaches the retention limit", () => {
    const recovery = new ToolResultRecovery();
    const text = "🧪".repeat(250_000);
    for (const callId of ["one", "two", "three", "four", "over-budget"]) {
      recovery.retain(callId, text, []);
    }
    expect(recovery.notice("one")).toBeDefined();
    expect(recovery.notice("four")).toBeDefined();
    expect(recovery.notice("over-budget")).toBeUndefined();
  });
});
