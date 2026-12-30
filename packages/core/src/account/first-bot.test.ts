import { describe, expect, it } from "vitest";
import { needsFirstBot } from "./first-bot.js";

const navigation = (
  options: { bots?: number; groups?: number; spaces?: boolean[] } = {},
): Parameters<typeof needsFirstBot>[0] => ({
  current: {
    bots: Array.from({ length: options.bots ?? 0 }),
    groups: Array.from({ length: options.groups ?? 0 }),
  },
  spaces: (options.spaces ?? [false]).map((hasContent) => ({ hasContent })),
});

describe("needsFirstBot", () => {
  it("asks only for an account whose Spaces never held a chat", () => {
    expect(needsFirstBot(navigation())).toBe(true);
    expect(needsFirstBot(navigation({ bots: 1, spaces: [true] }))).toBe(false);
    expect(needsFirstBot(navigation({ groups: 1, spaces: [true] }))).toBe(false);
  });

  it("leaves an emptied account and a new empty Space beside used ones alone", () => {
    // The server marks a Space whose bots were deleted as having content.
    expect(needsFirstBot(navigation({ spaces: [true] }))).toBe(false);
    expect(needsFirstBot(navigation({ spaces: [false, true] }))).toBe(false);
  });

  it("does not ask when the server says no first bot is due", () => {
    expect(needsFirstBot({ ...navigation(), firstBotDue: false })).toBe(false);
    expect(needsFirstBot({ ...navigation(), firstBotDue: true })).toBe(true);
  });

  it("does not ask before the Spaces are known", () => {
    expect(needsFirstBot(navigation({ spaces: [] }))).toBe(false);
  });
});
