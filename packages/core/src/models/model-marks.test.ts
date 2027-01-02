import { describe, expect, it } from "vitest";
import { modelMark } from "./model-marks.js";

describe("modelMark", () => {
  it("names the maker from the id prefix, then the catalog label, then the provider", () => {
    const claude = modelMark({ provider: "anthropic" });
    expect(claude).toBeDefined();
    expect(modelMark({ provider: "router", modelId: "anthropic/claude-x" })).toBe(claude);
    expect(modelMark({ provider: "router", modelLabel: "Anthropic: Claude X" })).toBe(claude);
    expect(modelMark({ provider: "openai-codex" })).toBe(modelMark({ provider: "openai" }));
    expect(modelMark({ provider: "router", modelId: "meta-llama/llama-x" })).toBe(
      modelMark({ provider: "meta" }),
    );
    expect(modelMark({ provider: "openai-compatible", modelId: "deepseek-v4-1-flash-1017" })).toBe(
      modelMark({ provider: "deepseek" }),
    );
    expect(modelMark({ provider: "openai-compatible", modelId: "gpt-5.4" })).toBe(
      modelMark({ provider: "openai" }),
    );
  });

  it("does not infer the maker from a custom server display name", () => {
    expect(
      modelMark({ provider: "openai-compatible", modelId: "local", modelLabel: "GPT: Chat" }),
    ).toBeUndefined();
  });

  it("resolves provider brand marks including hosted compatible presets", () => {
    expect(modelMark({ provider: "amazon-bedrock" })).toBeDefined();
    expect(modelMark({ provider: "azure" })).toBeDefined();
    expect(modelMark({ provider: "cerebras" })).toBeDefined();
    expect(modelMark({ provider: "cloudflare-workers-ai" })).toBe(
      modelMark({ provider: "cloudflare-ai-gateway" }),
    );
    expect(modelMark({ provider: "kimi-coding" })).toBe(modelMark({ provider: "moonshotai" }));
    expect(modelMark({ provider: "qwen-token-plan-individual" })).toBe(
      modelMark({ provider: "qwen" }),
    );
    expect(
      modelMark({ provider: "openai-compatible", providerName: "Ollama Cloud" }),
    ).toBeDefined();
    expect(modelMark({ provider: "openai-compatible", providerName: "DeepInfra" })).toBeDefined();
    expect(
      modelMark({ provider: "openai-compatible", providerName: "OpenAI-compatible" }),
    ).toBeUndefined();
  });

  it("has no mark for a maker it does not know", () => {
    expect(modelMark({ provider: "my-server", modelId: "local-model" })).toBeUndefined();
  });
});
