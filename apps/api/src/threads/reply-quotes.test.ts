import { meetingTranscriptMessage } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { pickReplyQuotes, verifiedQuote } from "./reply-quotes.js";

const tx = {
  message: {
    findMany: vi.fn().mockResolvedValue([
      { id: "m-1", role: "bot", blocks: [{ kind: "text", text: "The **first** passage." }] },
      { id: "m-2", role: "user", blocks: [{ kind: "text", text: "A second one." }] },
    ]),
  },
} as unknown as Prisma.TransactionClient;

describe("pickReplyQuotes", () => {
  it("drops a passage its message does not hold and keeps its comment in the text", async () => {
    const picked = await pickReplyQuotes(
      tx,
      "thread-1",
      [
        { messageId: "m-1", text: "first passage", comment: "Why?" },
        { messageId: "m-2", text: "not in the message", comment: "And this?" },
        { messageId: "gone", text: "deleted" },
        { messageId: "m-2", text: "second one", comment: "Agreed." },
      ],
      "Thanks",
      false,
    );
    expect(picked.quotes).toEqual([
      { messageId: "m-1", quote: "first passage", comment: "Why?" },
      { messageId: "m-2", quote: "second one", comment: "Agreed." },
    ]);
    expect(picked.text).toBe("Why?\n\nAgreed.\n\nAnd this?\n\nThanks");
    expect(picked.ownText).toBe("And this?\n\nThanks");
  });

  it("refuses a send left with nothing once no passage checks out", async () => {
    await expect(
      pickReplyQuotes(tx, "thread-1", [{ messageId: "gone", text: "deleted" }], undefined, false),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
  });
});

it("verifies selected meeting speech against the text shown in chat", () => {
  const blocks = [
    { kind: "text" as const, text: meetingTranscriptMessage("Review R&D <draft> today") },
  ];
  expect(verifiedQuote(blocks, "user", "R&D <draft>")).toBe("R&D <draft>");
  expect(verifiedQuote(blocks, "user", "R&amp;D")).toBeUndefined();
});

it("verifies both formatted selections and original Markdown without accepting invented text", () => {
  const text = "**Red** and **blue** [guide](https://example.test/colors)";
  const blocks = [{ kind: "text" as const, text }];
  expect(verifiedQuote(blocks, "user", "Red and blue")).toBe("Red and blue");
  const label = "Red and blue guide (\u2068example.test\u2069)";
  expect(verifiedQuote(blocks, "user", label)).toBe(label);
  expect(verifiedQuote(blocks, "user", text)).toBe(text);
  expect(verifiedQuote(blocks, "user", "Red and green")).toBeUndefined();
});
