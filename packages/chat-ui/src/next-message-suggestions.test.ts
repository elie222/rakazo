import { describe, expect, it } from "vitest";
import {
  MAX_NEXT_MESSAGE_SUGGESTION_CHARS,
  normalizeNextMessageSuggestion,
  resolveNextMessageSuggestionEnabled,
  shouldAcceptNextMessageSuggestion,
} from "./next-message-suggestions.js";

describe("resolveNextMessageSuggestionEnabled", () => {
  it("defaults to off and lets bot overrides win over account default", () => {
    expect(resolveNextMessageSuggestionEnabled({})).toBe(false);
    expect(resolveNextMessageSuggestionEnabled({ accountDefault: true })).toBe(true);
    expect(resolveNextMessageSuggestionEnabled({ accountDefault: true, botOverride: "off" })).toBe(
      false,
    );
    expect(resolveNextMessageSuggestionEnabled({ accountDefault: false, botOverride: "on" })).toBe(
      true,
    );
    expect(
      resolveNextMessageSuggestionEnabled({ accountDefault: true, botOverride: "inherit" }),
    ).toBe(true);
  });
});

describe("shouldAcceptNextMessageSuggestion", () => {
  const base = {
    expectedThreadId: "t1",
    activeThreadId: "t1",
    expectedReplyId: "r2",
    latestReplyId: "r2",
    composerText: "",
    pickerOpen: false,
  };

  it("accepts only when thread and reply match, composer is empty, and no picker is open", () => {
    expect(shouldAcceptNextMessageSuggestion(base)).toBe(true);
    expect(shouldAcceptNextMessageSuggestion({ ...base, activeThreadId: "t2" })).toBe(false);
    expect(shouldAcceptNextMessageSuggestion({ ...base, latestReplyId: "r3" })).toBe(false);
    expect(shouldAcceptNextMessageSuggestion({ ...base, composerText: "Hi" })).toBe(false);
    expect(shouldAcceptNextMessageSuggestion({ ...base, pickerOpen: true })).toBe(false);
  });
});

describe("normalizeNextMessageSuggestion", () => {
  it("strips wrapping quotes and collapses whitespace while rejecting blank or oversized text", () => {
    expect(normalizeNextMessageSuggestion('  "List the seven\n  pending guests?"  ')).toBe(
      "List the seven pending guests?",
    );
    expect(normalizeNextMessageSuggestion("   ")).toBeNull();
    expect(
      normalizeNextMessageSuggestion("x".repeat(MAX_NEXT_MESSAGE_SUGGESTION_CHARS + 1)),
    ).toBeNull();
  });
});
