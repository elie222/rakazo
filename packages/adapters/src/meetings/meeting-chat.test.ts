import { expect, it } from "vitest";
import { readChatMeeting } from "./meeting-chat.js";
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
