import { describe, expect, it } from "vitest";
import {
  chatModelRef,
  computeContextMeter,
  contextTokensOf,
  contextWindowFor,
  formatTokenCount,
  latestBotAnswer,
} from "./context-meter-data";

function record(overrides: Partial<Parameters<typeof contextTokensOf>[0]> = {}) {
  return {
    botId: "bot_1",
    provider: "provider-a",
    model: "model-a",
    inputTokens: 1_000,
    outputTokens: 500,
    cacheReadTokens: 70_000,
    cacheWriteTokens: 9_500,
    operationKind: "answer" as const,
    createdAt: "2026-01-01T12:00:00.000Z",
    ...overrides,
  };
}

const catalog = [{ provider: "provider-a", id: "model-a", contextWindow: 1_000_000 }];

describe("context meter", () => {
  it("counts the whole prompt and the reply of the newest answer", () => {
    expect(contextTokensOf(record())).toBe(81_000);
    expect(contextTokensOf(record({ cacheReadTokens: null, cacheWriteTokens: null }))).toBe(1_500);
    expect(contextTokensOf(record({ inputTokens: null }))).toBeNull();
  });

  it("picks the bot's newest answering call and skips other kinds and bots", () => {
    const newest = record({ createdAt: "2026-01-01T12:05:00.000Z", inputTokens: 5 });
    const records = [
      record(),
      newest,
      record({ createdAt: "2026-01-01T12:09:00.000Z", operationKind: "compaction" }),
      record({ createdAt: "2026-01-01T12:10:00.000Z", botId: "bot_2" }),
    ];
    expect(latestBotAnswer(records, "bot_1")).toBe(newest);
    expect(latestBotAnswer(records, "bot_3")).toBeNull();
  });

  it("prefers a connection's per-model window, then its own, then the model card", () => {
    expect(contextWindowFor("provider-a", "model-a", catalog, [])).toBe(1_000_000);
    expect(
      contextWindowFor("provider-a", "model-a", catalog, [
        { provider: "provider-a", modelId: "model-a", contextWindow: 500_000 },
      ]),
    ).toBe(500_000);
    expect(
      contextWindowFor("provider-a", "model-a", catalog, [
        { provider: "provider-a", modelId: "model-a", contextWindow: 500_000 },
        { provider: "provider-a", modelSettings: { "model-a": { contextWindow: 256_000 } } },
      ]),
    ).toBe(256_000);
    expect(contextWindowFor("provider-a", "unknown", catalog, [])).toBeUndefined();
  });

  it("builds the meter from the newest answer and its model's window", () => {
    expect(computeContextMeter("bot_1", [record()], catalog, [])).toEqual({
      usedTokens: 81_000,
      contextWindow: 1_000_000,
      percent: 8,
      model: "model-a",
    });
    expect(
      computeContextMeter("bot_1", [record({ inputTokens: 2_000_000 })], catalog, [])?.percent,
    ).toBe(100);
  });

  it("keeps the meter with dashes when a figure is missing, never inventing one", () => {
    expect(computeContextMeter(undefined, [record()], catalog, [])).toBeNull();
    // No recent answer: the window still comes from the bot's own model.
    expect(
      computeContextMeter("bot_1", [], catalog, [], { provider: "provider-a", model: "model-a" }),
    ).toEqual({ usedTokens: null, contextWindow: 1_000_000, percent: null, model: "model-a" });
    // Usage could not be read at all.
    expect(computeContextMeter("bot_1", undefined, catalog, [])).toEqual({
      usedTokens: null,
      contextWindow: null,
      percent: null,
      model: null,
    });
    // A model the catalog has no window for.
    expect(computeContextMeter("bot_1", [record({ model: "other" })], catalog, [])).toEqual({
      usedTokens: 81_000,
      contextWindow: null,
      percent: null,
      model: "other",
    });
  });

  it("falls back from the bot's model to the Space default", () => {
    expect(chatModelRef({ modelProvider: "a", modelId: "m" }, undefined)).toEqual({
      provider: "a",
      model: "m",
    });
    expect(
      chatModelRef(
        { modelProvider: null, modelId: null },
        { defaultProvider: "b", defaultModel: "n" },
      ),
    ).toEqual({ provider: "b", model: "n" });
    expect(chatModelRef(undefined, { defaultProvider: null, defaultModel: null })).toBeUndefined();
  });

  it("formats counts short", () => {
    expect(formatTokenCount(950)).toBe("950");
    expect(formatTokenCount(81_000)).toBe("81k");
    expect(formatTokenCount(90_507)).toBe("91k");
    expect(formatTokenCount(1_048_576)).toBe("1.05M");
    expect(formatTokenCount(1_000_000)).toBe("1M");
    expect(formatTokenCount(12_000_000)).toBe("12M");
  });
});
