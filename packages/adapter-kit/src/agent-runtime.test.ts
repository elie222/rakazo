import { describe, expect, it } from "vitest";
import { DEFAULT_CONTEXT_STRATEGY, resolveContextStrategy } from "./agent-runtime.js";

describe("resolveContextStrategy", () => {
  it("defaults to DEFAULT_CONTEXT_STRATEGY when unset or blank", () => {
    expect(resolveContextStrategy({})).toBe(DEFAULT_CONTEXT_STRATEGY);
    expect(resolveContextStrategy({ RAKAZO_CONTEXT_STRATEGY: "   " })).toBe(
      DEFAULT_CONTEXT_STRATEGY,
    );
  });

  it.each(["current", "retrieval", "snapshots", "cache-aware"] as const)(
    "accepts valid strategy %s",
    (strategy) => {
      expect(resolveContextStrategy({ RAKAZO_CONTEXT_STRATEGY: ` ${strategy} ` })).toBe(strategy);
    },
  );

  it("throws a clear error for an unknown strategy", () => {
    expect(() => resolveContextStrategy({ RAKAZO_CONTEXT_STRATEGY: "invalid" })).toThrow(
      'Invalid RAKAZO_CONTEXT_STRATEGY "invalid"',
    );
  });
});
