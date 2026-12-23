import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentUsage } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { cacheObservation } from "./pi-cache-observation.js";

const model: Model<Api> = {
  provider: "openai-compatible",
  id: "fixture",
  api: "openai-completions",
  name: "fixture",
  baseUrl: "https://model.example.test/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 },
  contextWindow: 4096,
  maxTokens: 256,
};
const usage: AgentUsage = {
  inputTokens: 500,
  outputTokens: 2,
  cacheReadTokens: 400,
  cacheWriteTokens: 100,
};

describe("cache observation model family", () => {
  it.each([
    ["deepseek-ai/DeepSeek-V4.1-Flash", "deepseek"],
    ["deepseek-ai/deepseek-v4.1-flash", "deepseek"],
    ["DeepSeek-V4.1-Flash", "deepseek"],
    ["openai/GPT-5", "gpt"],
    ["anthropic/Claude-Sonnet", "claude"],
    ["deepseek-ai/unknown", "other"],
  ])("recognizes the family of %s independently of casing", (id, family) => {
    expect(cacheObservation({ ...model, id }, usage).modelFamily).toBe(family);
  });
});
