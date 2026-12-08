import { describe, expect, it } from "vitest";
import { changesBotBehavior } from "./bot-behavior.js";

describe("changesBotBehavior", () => {
  const existing = {
    instructions: "Answer briefly.",
    modelProvider: "azure-openai-responses",
    modelId: "model-fixture",
    thinkingLevel: "low",
    voiceId: null,
    disabledBuiltinTools: ["tool-a", "tool-b"],
  };

  it("leaves how a bot is shown and where it sits to every member", () => {
    const input = {
      name: "x",
      description: "y",
      color: "#8B5CF6",
      notifyOnFinish: false,
      dailyCheckIns: false,
      pinned: true,
      sectionId: null,
    };
    expect(changesBotBehavior(existing, input)).toBe(false);
  });

  it("ignores settings a save resends unchanged, reordered or under a provider's older id", () => {
    const input = {
      name: "x",
      modelProvider: "azure",
      modelId: "model-fixture",
      thinkingLevel: "low",
      voiceId: null,
      disabledBuiltinTools: ["tool-b", "tool-a"],
    };
    expect(changesBotBehavior(existing, input)).toBe(false);
  });

  it("covers instructions, model, voice and tools, including clearing them", () => {
    expect(changesBotBehavior(existing, { instructions: "" })).toBe(true);
    expect(changesBotBehavior(existing, { modelProvider: null, modelId: null })).toBe(true);
    expect(changesBotBehavior(existing, { voiceId: "voice-fixture" })).toBe(true);
    expect(changesBotBehavior(existing, { disabledBuiltinTools: [] })).toBe(true);
  });
});
