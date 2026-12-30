import { describe, expect, it } from "vitest";
import {
  estimatePromptTokens,
  formatPromptBreakdown,
  measurePromptSections,
} from "./prompt-breakdown.js";

describe("estimatePromptTokens", () => {
  it("returns 0 for empty strings and rounds up by 4 chars per token", () => {
    expect(estimatePromptTokens("")).toBe(0);
    expect(estimatePromptTokens("abcd")).toBe(1);
    expect(estimatePromptTokens("abcde")).toBe(2);
  });
});

describe("measurePromptSections", () => {
  it("omits empty sections, computes shares, and sorts largest-first", () => {
    const breakdown = measurePromptSections([
      { name: "memory", text: "a".repeat(40) },
      { name: "empty", text: "" },
      { name: "tools", text: "b".repeat(120) },
      { name: "base", text: "c".repeat(40) },
    ]);

    expect(breakdown.totalChars).toBe(200);
    expect(breakdown.totalEstimatedTokens).toBe(50);
    expect(breakdown.sections.map((section) => section.name)).toEqual(["tools", "base", "memory"]);
    expect(breakdown.sections[0]?.share).toBeCloseTo(0.6);
    expect(breakdown.sections[1]?.share).toBeCloseTo(0.2);
  });

  it("formats a readable summary for logs", () => {
    const breakdown = measurePromptSections([
      { name: "tools", text: "x".repeat(300) },
      { name: "base", text: "y".repeat(100) },
    ]);
    expect(formatPromptBreakdown(breakdown)).toBe(
      [
        "Prompt breakdown (~100 tokens, 400 chars):",
        "- tools: ~75 tokens (75.0%)",
        "- base: ~25 tokens (25.0%)",
      ].join("\n"),
    );
  });
});
