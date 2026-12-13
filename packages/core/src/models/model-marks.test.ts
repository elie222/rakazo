import { describe, expect, it } from "vitest";
import { modelMark, providerMark } from "./model-marks.js";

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

  it("has no mark for a maker it does not know", () => {
    expect(modelMark({ provider: "my-server", modelId: "local-model" })).toBeUndefined();
  });
});

describe("providerMark", () => {
  it("marks a connection saved under Azure's older id as Azure", () => {
    expect(providerMark({ provider: "azure-openai-responses", name: "Work" })).toBe(
      providerMark({ provider: "azure" }),
    );
  });
  it("names the service a connection runs on, then a compatible service by its name", () => {
    expect(providerMark({ provider: "anthropic", name: "Claude (Work)" })).toBe(
      modelMark({ provider: "anthropic" }),
    );
    expect(providerMark({ provider: "google-vertex" })).toBeDefined();
    expect(providerMark({ provider: "google-vertex" })).not.toBe(
      providerMark({ provider: "google" }),
    );
    expect(providerMark({ provider: "openai-compatible", name: "DeepInfra (Work)" })).toBe(
      providerMark({ provider: "deepinfra" }),
    );
    expect(providerMark({ provider: "openai-compatible", name: "My server" })).toBeUndefined();
  });
});
