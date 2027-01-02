import { expect, it } from "vitest";
import { meetingChatOf, readChatMeeting } from "./meeting-chat.js";
import { meetingTranscriptText } from "./meeting-transcript.js";

it("keeps a character spanning the transcript page boundary intact across tool calls", async () => {
  const turn = { speaker: "Sam", startMs: 0, text: "" };
  turn.text = `${"a".repeat(7_999 - meetingTranscriptText([turn]).length)}🎉 done`;
  const transcript = JSON.stringify([turn]);
  const prisma = {
    meetingSession: { findFirst: async () => ({ id: "meeting", transcript, attendees: null }) },
  } as unknown as Parameters<typeof readChatMeeting>[0];
  const read = (offset: number) =>
    readChatMeeting(prisma, { spaceId: "s", botId: "b" }, "meeting", offset);
  const first = await read(0);
  expect(first?.next_offset).toBe(7_999);
  const second = await read(first!.next_offset!);
  expect(second?.transcript).toBe("🎉 done");
  expect(second?.next_offset).toBeNull();
});

it("reads every shared meeting in the bot's chat, and only a member's own in their private chat", () => {
  const thread = { id: "t", botId: "b", groupId: null, externalConversationId: null };
  const privateChat = { ...thread, botId: null, memberBotId: "b", memberUserId: "ana" };
  const bot = { spaceId: "s", botId: "b" };
  const run = { ...bot, userId: "ana", trigger: "user" };
  expect(meetingChatOf(run, thread, null)).toEqual(bot);
  expect(meetingChatOf(run, privateChat, null)).toEqual({ ...bot, memberUserId: "ana" });
  expect(meetingChatOf({ ...run, userId: "ben" }, privateChat, null)).toBeUndefined();
  expect(meetingChatOf(run, { ...thread, groupId: "g" }, null)).toBeUndefined();
  expect(
    meetingChatOf({ ...bot, userId: "ana", trigger: "routine" }, thread, null),
  ).toBeUndefined();
});
