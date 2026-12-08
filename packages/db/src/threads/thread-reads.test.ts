import { describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import {
  botChatMutedFor,
  chatHoldsFor,
  chatMutedByDefault,
  mutedFor,
  ownerHearsChat,
} from "./thread-reads.js";

describe("a chat's mute", () => {
  it("follows the bot's own switch until the member chooses", () => {
    expect(chatMutedByDefault({ notifyOnFinish: false })).toBe(true);
    expect(chatMutedByDefault({ notifyOnFinish: true })).toBe(false);
    expect(chatMutedByDefault(null)).toBe(false);
    expect(mutedFor({ reads: [] }, { notifyOnFinish: false })).toBe(true);
    expect(mutedFor({ reads: [{ muted: false }] }, { notifyOnFinish: false })).toBe(false);
    expect(mutedFor({ reads: [{ muted: true }] }, { notifyOnFinish: true })).toBe(true);
    // A group has no bot setting to follow, so it is muted only when the member chooses, even
    // when the bot that answers in it is silent.
    expect(mutedFor({ reads: [] })).toBe(false);
    expect(mutedFor({ groupId: "group-1", reads: [] }, { notifyOnFinish: false })).toBe(false);
  });

  it("hears the owner's own run unless the chat is silent by its bot's switch", () => {
    // An explicit mute still lets the owner's question, takeover or failure through.
    expect(ownerHearsChat(true, true)).toBe(true);
    expect(ownerHearsChat(false, true)).toBe(true);
    expect(ownerHearsChat(null, true)).toBe(false);
    expect(ownerHearsChat(undefined, false)).toBe(true);
  });
});

describe("a connected conversation's hold", () => {
  const holds = (
    rows: Array<{ threadId: string; snoozedUntil: Date | null; muted: boolean | null }>,
  ) =>
    chatHoldsFor(
      {
        threadRead: { findMany: async () => rows.map((row) => ({ ...row, userId: "user-1" })) },
      } as unknown as PrismaClient,
      "conversation",
      ["user-1"],
      "bot-chat",
    );

  it("lets the bot chat's mute stand in when the conversation only snoozed", async () => {
    const result = await holds([
      { threadId: "conversation", snoozedUntil: new Date(Date.now() + 60_000), muted: null },
      { threadId: "bot-chat", snoozedUntil: null, muted: false },
    ]);
    expect(result.get("user-1")).toEqual({ snoozed: true, muted: false });
  });

  it("keeps the conversation's own choice over the bot chat's", async () => {
    const result = await holds([
      { threadId: "conversation", snoozedUntil: null, muted: true },
      { threadId: "bot-chat", snoozedUntil: null, muted: false },
    ]);
    expect(result.get("user-1")).toEqual({ snoozed: false, muted: true });
  });
});

describe("a private bot's mute", () => {
  it("reads the member's own chat rather than the shared one", async () => {
    const prisma = {
      bot: { findUnique: async () => ({ conversationMode: "private" }) },
      thread: {
        findUnique: async ({ where }: { where: Record<string, unknown> }) =>
          "memberBotId_memberUserId" in where ? { id: "member-thread" } : { id: "shared-thread" },
      },
      threadRead: {
        findFirst: async ({ where }: { where: { threadId: string } }) =>
          where.threadId === "member-thread" ? { muted: true } : null,
      },
    } as unknown as PrismaClient;
    await expect(
      botChatMutedFor(prisma, { botId: "bot-1", userId: "user-1" }, { notifyOnFinish: true }),
    ).resolves.toBe(true);
  });
});
