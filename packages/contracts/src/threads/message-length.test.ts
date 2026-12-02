import { describe, expect, it } from "vitest";
import { messageWithQuotesFits, THREAD_MESSAGE_TEXT_MAX_LENGTH } from "./thread.js";
import { cleanQuoteComment } from "./thread-message.js";

describe("a reply with quotes", () => {
  it("fits when its text, quotes and comments together stay within the message limit", () => {
    const text = "a".repeat(THREAD_MESSAGE_TEXT_MAX_LENGTH - 30);
    const quotes = ["q".repeat(20)];
    expect(messageWithQuotesFits({ text, quotes, comments: ["c".repeat(10), null] })).toBe(true);
    expect(messageWithQuotesFits({ text, quotes, comments: ["c".repeat(11)] })).toBe(false);
  });

  it("keeps a comment trimmed, capped without splitting a pair, and drops a blank one", () => {
    expect(cleanQuoteComment("  why  ")).toBe("why");
    expect(cleanQuoteComment("   ")).toBeUndefined();
    expect(cleanQuoteComment(7)).toBeUndefined();
    expect(cleanQuoteComment(`${"c".repeat(499)}😀`)).toBe("c".repeat(499));
  });
});
