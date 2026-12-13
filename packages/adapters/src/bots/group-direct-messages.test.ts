import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { currentTurnDataPrompt } from "../runs/assembly/run-instructions.prompt.js";
import { loadGroupDirectMessages } from "./group-direct-messages.js";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 13, 4, minute));

function db(bot: { conversationMode: string; access: string }) {
  return {
    bot: { findUnique: async () => ({ ...bot, thread: { id: "chief-chat" } }) },
    chatGroupMember: { findMany: async () => [{ botId: "shakespeare" }] },
    // Newest first, as the chat is read.
    message: {
      findFirst: async () => ({ seq: 3 }),
      findMany: async () => [
        {
          id: "m4",
          createdAt: at(55),
          // An older or damaged row with no text is skipped, not a failed turn.
          blocks: [{ kind: "bot_message_sent", toBotId: "shakespeare", toBotName: "Shakespeare" }],
        },
        {
          id: "m3",
          createdAt: at(52),
          blocks: [
            {
              kind: "bot_message_received",
              fromBotId: "shakespeare",
              fromBotName: "Shakespeare",
              text: "Cut the last line.",
              hop: 1,
            },
          ],
        },
        {
          id: "m2",
          createdAt: at(40),
          blocks: [
            { kind: "bot_message_sent", toBotId: "editor", toBotName: "Editor", text: "Not here." },
          ],
        },
        {
          id: "m1",
          createdAt: at(34),
          blocks: [
            {
              kind: "bot_message_sent",
              toBotId: "shakespeare",
              toBotName: "Shakespeare",
              text: "Psst, the 14th step.",
            },
          ],
        },
      ],
    },
  } as unknown as PrismaClient;
}

describe("a group run's direct messages with the group's members", () => {
  it("hands the bot its own messages with members, oldest first, as current turn data", async () => {
    const messages = await loadGroupDirectMessages(
      db({ conversationMode: "shared", access: "space" }),
      "planning",
      "chief",
    );
    expect(messages).toEqual([
      {
        at: "2026-12-13T04:34:00.000Z",
        direction: "sent",
        bot: "Shakespeare",
        text: "Psst, the 14th step.",
      },
      {
        at: "2026-12-13T04:52:00.000Z",
        direction: "received",
        bot: "Shakespeare",
        text: "Cut the last line.",
      },
    ]);
    const turnData = JSON.parse(
      currentTurnDataPrompt(undefined, undefined, messages)!.split("\n")[1]!,
    );
    expect(turnData.directMessagesWithGroupMembers).toEqual(messages);
  });

  it("reads nothing from a chat not every Space member can open", async () => {
    for (const bot of [
      { conversationMode: "private", access: "space" },
      { conversationMode: "shared", access: "selected" },
    ]) {
      expect(await loadGroupDirectMessages(db(bot), "planning", "chief")).toEqual([]);
    }
  });
});
