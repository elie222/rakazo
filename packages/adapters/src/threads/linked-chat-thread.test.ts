import { describe, expect, it, vi } from "vitest";
import { isLinkedChat } from "./linked-chat-thread.js";

describe("isLinkedChat", () => {
  it("refuses a stale shared thread once the bot switches to private chats", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ conversationMode: "private", userId: "alice" }]),
      thread: {
        findUnique: vi.fn().mockResolvedValue({
          botId: "bot-1",
          memberBotId: null,
          memberUserId: null,
          bot: { conversationMode: "private", userId: "alice" },
          memberBot: null,
        }),
      },
      spaceMember: { findFirst: vi.fn() },
    };

    await expect(
      isLinkedChat(tx as never, {
        threadId: "thread-shared",
        botId: "bot-1",
        userId: "bob",
        spaceId: "space-1",
      }),
    ).resolves.toBe(false);
  });

  it("accepts a non-owner Space member's private chat while the bot is in private mode", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ conversationMode: "private", userId: "alice" }]),
      thread: {
        findUnique: vi.fn().mockResolvedValue({
          botId: null,
          memberBotId: "bot-1",
          memberUserId: "bob",
          bot: null,
          memberBot: { conversationMode: "private", userId: "alice" },
        }),
      },
      spaceMember: { findFirst: vi.fn().mockResolvedValue({ id: "member-bob" }) },
    };

    await expect(
      isLinkedChat(tx as never, {
        threadId: "thread-bob",
        botId: "bot-1",
        userId: "bob",
        spaceId: "space-1",
      }),
    ).resolves.toBe(true);
  });
});
