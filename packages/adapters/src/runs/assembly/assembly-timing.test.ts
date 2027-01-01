import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it } from "vitest";
import { assemblyTiming } from "./assembly-timing.js";

describe("run assembly timing", () => {
  it("separates the full discovery from the time it alone delayed context", async () => {
    let now = 0;
    const timing = assemblyTiming(() => now);
    const gate = deferred();
    now = 10;
    const discovery = timing.measure("connector_discovery", () => gate.promise);
    timing.stage("history");
    now = 40;
    timing.stage("turn_context");
    await timing.measure("images", async () => {
      now = 45;
    });
    await timing.measure("recall", async () => {
      now = 70;
    });
    now = 100;
    gate.resolve();
    await discovery;
    timing.contextJoined();
    expect(timing.finish()).toEqual({
      "run.assembly_ms": 100,
      "run.assembly_saved_turn_ms": 10,
      "run.assembly_history_ms": 30,
      "run.assembly_turn_context_ms": 60,
      "run.assembly_last_stage": "turn_context",
      "run.assembly_images_ms": 5,
      "run.assembly_recall_ms": 25,
      "run.assembly_connector_discovery_ms": 90,
      "run.assembly_connector_blocked_ms": 30,
    });
  });

  it("distinguishes fully overlapped discovery from skipped discovery", async () => {
    let now = 0;
    const timing = assemblyTiming(() => now);
    await timing.measure("connector_discovery", async () => {
      now = 5;
    });
    await timing.measure("memory", async () => {
      now = 12;
    });
    timing.contextJoined();
    expect(timing.finish()).toMatchObject({ "run.assembly_connector_blocked_ms": 0 });
    const skipped = assemblyTiming();
    skipped.contextJoined();
    expect(Object.keys(skipped.finish())).not.toContain("run.assembly_connector_blocked_ms");
  });

  it("keeps elapsed times on failure without logging the rejection or claiming a completed join", async () => {
    let now = 0;
    const timing = assemblyTiming(() => now);
    const failure = new Error("private");
    await expect(
      timing.measure("connector_discovery", async () => {
        now = 15;
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(timing.finish()).toEqual({
      "run.assembly_saved_turn_ms": 15,
      "run.assembly_ms": 15,
      "run.assembly_last_stage": "saved_turn",
      "run.assembly_connector_discovery_ms": 15,
    });
  });
});
