import type { JobPublisher } from "@rakazo/adapter-kit";
import { messageBlockForArtifact } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { MEETING_RECAP_MESSAGE, meetingRecapPrompt } from "../runs/wakeups/wakes.prompt.js";
import { linkedChatThread } from "../threads/linked-chat-thread.js";
import { READ_MEETING_TRANSCRIPT } from "./meeting-chat.tool-definition.js";

/** Sends a chat message with the transcript file so the bot posts a short recap. */
export async function sendMeetingRecap(
  deps: {
    prisma: PrismaClient;
    jobs: JobPublisher;
    events: Pick<ThreadEvents, "sendUserMessage">;
  },
  session: { id: string; spaceId: string; userId: string; botId: string },
  artifact: { id: string; name: string; mimeType: string; size: number },
): Promise<string | null> {
  const { prisma, jobs, events } = deps;
  const { id, spaceId, userId, botId } = session;
  const bot = await prisma.bot.findFirst({
    where: {
      id: botId,
      spaceId,
      archivedAt: null,
      NOT: { disabledBuiltinTools: { has: READ_MEETING_TRANSCRIPT } },
    },
    select: { id: true },
  });
  if (!bot) return null;
  const chat = await linkedChatThread(prisma, { spaceId, userId, botId });
  if (!chat) return null;
  const sent = await events.sendUserMessage({
    spaceId,
    threadId: chat.id,
    botId,
    userId,
    blocks: [{ kind: "text", text: MEETING_RECAP_MESSAGE }, messageBlockForArtifact(artifact)],
    prompt: meetingRecapPrompt(id),
    trigger: "user",
    clientNonce: `meeting-recap:${id}`,
  });
  if (sent.runId) await wakeRun(jobs, sent.runId);
  return sent.runId;
}
