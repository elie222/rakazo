import { describe, expect, it } from "vitest";
import { resolveBotFallbacks } from "./bot-fallback-policy.js";

describe("resolveBotFallbacks", () => {
  const accountFallbacks = ["model-a", "model-b"];

  it("inherits account fallbacks by default or when mode is account", () => {
    expect(resolveBotFallbacks({ accountFallbacks })).toEqual(["model-a", "model-b"]);
    expect(resolveBotFallbacks({ policy: { mode: "account" }, accountFallbacks })).toEqual([
      "model-a",
      "model-b",
    ]);
  });

  it("uses only custom fallbacks or disables fallbacks when configured", () => {
    expect(
      resolveBotFallbacks({
        policy: { mode: "custom", fallbacks: ["local-router"] },
        accountFallbacks,
      }),
    ).toEqual(["local-router"]);
    expect(resolveBotFallbacks({ policy: { mode: "none" }, accountFallbacks })).toEqual([]);
  });
});
