import { describe, expect, it } from "vitest";
import { threadSendInput } from "./thread-send.js";

describe("threads.send input bounds", () => {
  it("requires nonblank text or an attachment", () => {
    expect(threadSendInput.safeParse({ botId: "bot-1" }).success).toBe(false);
    expect(threadSendInput.safeParse({ botId: "bot-1", text: "  ", artifactIds: [] }).success).toBe(
      false,
    );
    expect(threadSendInput.safeParse({ botId: "bot-1", artifactIds: ["artifact-1"] }).success).toBe(
      true,
    );
  });

  it("accepts a reply made only of a quote, and still refuses an empty send without one", () => {
    const quoted = { botId: "bot-1", replyToMessageId: "message-1", replyQuote: "Some passage" };
    expect(threadSendInput.safeParse({ ...quoted, text: "  " }).success).toBe(true);
    // A comment is not a quote, and a reply to a whole message quotes nothing.
    expect(threadSendInput.safeParse({ botId: "bot-1", replyQuoteComment: "Why" }).success).toBe(
      false,
    );
    expect(
      threadSendInput.safeParse({ botId: "bot-1", replyToMessageId: "message-1" }).success,
    ).toBe(false);
  });

  it("bounds each comment, each further quote and how many there are", () => {
    const quoted = { botId: "bot-1", replyToMessageId: "message-1", replyQuote: "Some passage" };
    const send = (extra: object) => threadSendInput.safeParse({ ...quoted, ...extra }).success;
    const extras = (count: number, quote: object = {}) => ({
      extraReplyQuotes: Array.from({ length: count }, (_, index) => ({
        messageId: `message-${index + 2}`,
        text: "x",
        ...quote,
      })),
    });
    expect(send({ replyQuoteComment: "c".repeat(500) })).toBe(true);
    expect(send({ replyQuoteComment: "c".repeat(501) })).toBe(false);
    expect(send(extras(1, { comment: "c".repeat(501) }))).toBe(false);
    expect(send(extras(1, { text: "q".repeat(2_001) }))).toBe(false);
    expect(send(extras(99, { comment: "why" }))).toBe(true);
    expect(send(extras(100))).toBe(false);
    // Further quotes follow a first one, and never come from a page.
    expect(threadSendInput.safeParse({ botId: "bot-1", text: "hi", ...extras(1) }).success).toBe(
      false,
    );
    expect(send({ fromPage: true, ...extras(1) })).toBe(false);
  });

  it("accepts chat text within the length bound", () => {
    const parsed = threadSendInput.safeParse({ botId: "bot-1", text: "a".repeat(100_000) });
    expect(parsed.success).toBe(true);
  });

  it("rejects chat text past the length bound", () => {
    const parsed = threadSendInput.safeParse({ botId: "bot-1", text: "a".repeat(100_001) });
    expect(parsed.success).toBe(false);
  });
});
