import { expect, it } from "vitest";
import { recommendedModelIds } from "./recommended-models.js";

it("starts an aggregator's short list with its own pick, then the popular providers' picks it carries", () => {
  const catalog = [
    { provider: "google", id: "gemini-4", recommended: true },
    { provider: "openai-codex", id: "gpt-6.2-sol", recommended: true },
    { provider: "anthropic", id: "claude-haiku-5-5", recommended: true },
    { provider: "openrouter", id: "openai/gpt-6.2-sol:batch" },
    { provider: "openrouter", id: "openai/gpt-6.2-sol" },
    { provider: "openrouter", id: "anthropic/claude-haiku-5.5", recommended: true },
  ];
  expect(recommendedModelIds(catalog, "openrouter")).toEqual([
    "anthropic/claude-haiku-5.5",
    "openai/gpt-6.2-sol",
  ]);
  expect(recommendedModelIds(catalog, "google")).toEqual(["gemini-4"]);
});
