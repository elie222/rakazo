import type { Prisma } from "@autobots/db";
import { describe, expect, it, vi } from "vitest";
import { pickReplyQuotes } from "./reply-quotes.js";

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
