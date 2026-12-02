import { createStreamingRedactor, toolResultTaintsRun } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import { restoreLocationRedactions } from "./run-location-tool.js";

describe("restoreLocationRedactions", () => {
  it("hides a resumed turn's location again, with and without its sign", () => {
    const ctx = {
      secrets: [] as string[],
      state: { reply: { pendingProgress: "", redactor: createStreamingRedactor([]) } },
    };
    const answer = { status: "ok", latitude: "45.502", longitude: "-73.567" };
    restoreLocationRedactions(ctx as unknown as RunContext, "get_current_location", [
      { type: "text", text: JSON.stringify(answer) },
    ]);
    expect(ctx.secrets).toEqual(["45.502", "-73.567", "73.567"]);
  });
});

it("lets a location answer leave later reads untainted, since it holds only checked numbers", () => {
  expect(toolResultTaintsRun("get_current_location")).toBe(false);
});
