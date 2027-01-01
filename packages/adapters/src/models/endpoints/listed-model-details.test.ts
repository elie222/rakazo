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

  it("reads capabilities and token limits from nested modality documents", () => {
    expect(
      listedModelDetails({
        id: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
        name: "DeepSeek: DeepSeek V4.1 Flash 1214",
        input_modalities: [
          {
            type: "text",
            supported_inputs: {
              max_context_length: { value: 1_048_576, unit: "token" },
            },
            pricing: [
              { type: "prompt", unit: "token", cost_usd: "0.0000001" },
              { type: "cached_prompt", unit: "token", cost_usd: "0.000000002" },
            ],
          },
          {
            type: "image",
            supported_inputs: {
              sources: { type: "enum", values: ["url", "base64"] },
              references: { type: "integer", min: 0, max: 32 },
            },
          },
        ],
        output_modalities: [
          {
            type: "text",
            max_length: { value: 393_216, unit: "token" },
            supported_parameters: {
              reasoning: { type: "boolean" },
              reasoning_effort: {
                type: "enum",
                values: ["none", "low", "medium", "high", "max"],
              },
              tools: { type: "boolean" },
            },
            pricing: [{ type: "completion", unit: "token", cost_usd: "0.0000004" }],
          },
        ],
      }),
    ).toEqual({
      displayName: "DeepSeek: DeepSeek V4.1 Flash 1214",
      contextWindow: 1_048_576,
      maxTokens: 393_216,
      images: true,
      maxImagesPerPrompt: 32,
      reasoning: true,
      thinkingLevels: ["off", "low", "medium", "high", "max"],
      cost: { input: 0.1, output: 0.4, cacheRead: 0.002, cacheWrite: 0 },
    });
  });

  it("treats unusable modality values as no support", () => {
    expect(
      listedModelDetails({
        input_modalities: [
          { type: "text" },
          {
            type: "image",
            supported_inputs: { sources: { type: "enum", values: [] } },
          },
        ],
        output_modalities: [
          {
            type: "text",
            supported_parameters: {
              reasoning_effort: { type: "enum", values: [] },
            },
          },
        ],
      }),
    ).toEqual({ images: false, reasoning: false, thinkingLevels: [] });
    expect(
      listedModelDetails({
        input_modalities: [
          { type: "text" },
          { type: "image", supported_inputs: { sources: { type: "enum", values: ["url"] } } },
        ],
      }).images,
    ).toBe(false);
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

  it("reads nested modality token pricing", () => {
    expect(
      listedModelPricing({
        input_modalities: [
          {
            type: "text",
            pricing: [
              { type: "prompt", unit: "token", cost_usd: "0.0000001" },
              { type: "cached_prompt", unit: "token", cost_usd: "0.000000002" },
              { type: "cache_write", unit: "token", cost_usd: "0" },
            ],
          },
        ],
        output_modalities: [
          {
            type: "text",
            pricing: [
              { type: "completion", unit: "token", cost_usd: "0.0000004" },
              { type: "completion", unit: "image", cost_usd: "0.05" },
            ],
          },
        ],
      }),
    ).toEqual({ input: 0.1, output: 0.4, cacheRead: 0.002, cacheWrite: 0 });
  });

  it("ignores a tier whose unit conversion overflows", () => {
    const input = { price: { USD: 1 }, units: 1e-305 };
    const output = { price: { USD: 1 }, units: 1 };
    const providers = { example: { pricing: [{ tokens: { input, output } }] } };
    expect(listedModelPricing({ providers })).toBeUndefined();
  });
});
