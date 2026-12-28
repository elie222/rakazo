import { describe, expect, it } from "vitest";
import { listedModelDetails, listedModelPricing } from "./listed-model-details.js";

describe("listedModelDetails", () => {
  it("prefers a display name and ignores invalid labels without losing capabilities", () => {
    expect(listedModelDetails({ display_name: "  Fast Chat ", name: "Other" })).toEqual({
      displayName: "Fast Chat",
    });
    expect(listedModelDetails({ display_name: " ", name: "Local Chat" })).toEqual({
      displayName: "Local Chat",
    });
    expect(
      listedModelDetails({ display_name: 42, name: "x".repeat(600), max_tokens: 1000 }),
    ).toEqual({ maxTokens: 1000 });
  });

  it.each(["\ud800", "\u200b", "Local\u202eChat"])("ignores unsafe names: %j", (name) => {
    expect(listedModelDetails({ name, max_tokens: 1000 })).toEqual({ maxTokens: 1000 });
  });

  it("reads capabilities and token limits from an Anthropic-style list", () => {
    expect(
      listedModelDetails({
        id: "fixture",
        max_input_tokens: 1_000_000,
        max_tokens: 128_000,
        capabilities: { image_input: { supported: false }, thinking: { supported: true } },
      }),
    ).toEqual({ contextWindow: 1_000_000, maxTokens: 128_000, images: false, reasoning: true });
  });

  it("reads modalities and parameters from an OpenRouter-style list", () => {
    expect(
      listedModelDetails({
        id: "fixture",
        context_length: 200_000,
        top_provider: { max_completion_tokens: 64_000 },
        architecture: { input_modalities: ["text", "image"] },
        supported_parameters: ["tools"],
      }),
    ).toEqual({ contextWindow: 200_000, maxTokens: 64_000, images: true, reasoning: false });
  });

  it("distinguishes no usable reasoning efforts from an unreadable list", () => {
    const reasoning = (levels: unknown) =>
      listedModelDetails({ supported_reasoning_levels: levels }).reasoning;
    expect(reasoning([])).toBe(false);
    expect(reasoning([{ effort: "future" }])).toBe(false);
    expect(reasoning([{ effort: null }])).toBeUndefined();
    expect(reasoning(undefined)).toBeUndefined();
  });

  it("keeps the context window when the output limit leaves no room for input", () => {
    expect(
      listedModelDetails({
        max_input_tokens: 8_000,
        max_tokens: 8_000,
        capabilities: { image_input: { supported: true } },
      }),
    ).toEqual({ contextWindow: 8_000, images: true });
  });
});

describe("listedModelPricing", () => {
  it.each(["", "  ", "1e308"])("ignores invalid completion prices (%j)", (completion) => {
    expect(listedModelPricing({ pricing: { prompt: "0.000001", completion } })).toBeUndefined();
  });

  it("keeps an explicit zero completion price", () => {
    expect(listedModelPricing({ pricing: { prompt: "0.000001", completion: "0" } })).toMatchObject({
      input: 1,
      output: 0,
    });
  });

  it("ignores a tier whose unit conversion overflows", () => {
    const input = { price: { USD: 1 }, units: 1e-305 };
    const output = { price: { USD: 1 }, units: 1 };
    const providers = { example: { pricing: [{ tokens: { input, output } }] } };
    expect(listedModelPricing({ providers })).toBeUndefined();
  });
});
