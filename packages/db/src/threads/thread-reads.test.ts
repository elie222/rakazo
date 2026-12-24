import { describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import {
  botChatMutedFor,
  chatHoldsFor,
  chatMutedByDefault,
  mutedFor,
  ownerHearsChat,
  setBotNotifyFor,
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

describe("a private bot's mute write", () => {
  it("records it on the caller's own chat, creating that chat when it is missing", async () => {
    let created = false;
    const saved: Array<{ threadId: string; muted?: boolean }> = [];
    const prisma = {
      bot: { findUnique: async () => ({ conversationMode: "private" }) },
      thread: {
        findUnique: async ({ where }: { where: Record<string, unknown> }) => {
          if ("memberBotId_memberUserId" in where) return created ? { id: "member-thread" } : null;
          return {
            groupId: null,
            bot: { notifyOnFinish: true },
            memberBot: { notifyOnFinish: true },
            reads: [],
          };
        },
        createMany: async () => {
          created = true;
        },
      },
      $transaction: async (work: (tx: unknown) => unknown) => work(prisma),
      $queryRaw: async () => [{ nextMessageSeq: 3 }],
      threadRead: {
        upsert: async (args: {
          where: { threadId_userId: { threadId: string } };
          create: { muted?: boolean };
        }) =>
          saved.push({
            threadId: args.where.threadId_userId.threadId,
            muted: args.create.muted,
          }),
      },
    } as unknown as PrismaClient;

    await expect(
      setBotNotifyFor(prisma, { botId: "bot-1", spaceId: "space-1", userId: "user-1" }, false),
    ).resolves.toBe(true);
    expect(created).toBe(true);
    expect(saved).toEqual([{ threadId: "member-thread", muted: true }]);
  });

  it("records a restored mute that matches the chat's default", async () => {
    const saved: boolean[] = [];
    const prisma = {
      bot: { findUnique: async () => ({ conversationMode: "private" }) },
      thread: {
        findUnique: async ({ where }: { where: Record<string, unknown> }) =>
          "memberBotId_memberUserId" in where
            ? { id: "member-thread" }
            : { groupId: null, bot: null, memberBot: { notifyOnFinish: false }, reads: [] },
      },
      $transaction: async (work: (tx: unknown) => unknown) => work(prisma),
      $queryRaw: async () => [{ nextMessageSeq: 3 }],
      threadRead: {
        upsert: async (args: { create: { muted: boolean } }) => saved.push(args.create.muted),
      },
    } as unknown as PrismaClient;
    const input = { botId: "bot-1", spaceId: "space-1", userId: "user-1" };

    // Silent by the bot's switch, a plain mute stays implicit; a restored one is written.
    await setBotNotifyFor(prisma, input, false);
    expect(saved).toEqual([]);
    await setBotNotifyFor(prisma, input, false, { record: true });
    expect(saved).toEqual([true]);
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
