import type { JobPublisher } from "@rakazo/adapter-kit";
import { messageBlockForArtifact } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { emitSpaceEvent } from "../events/space-events.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { MEETING_RECAP_MESSAGE, meetingRecapPrompt } from "../runs/wakeups/wakes.prompt.js";
import { linkedChatThread } from "../threads/linked-chat-thread.js";
import { READ_MEETING_TRANSCRIPT } from "./meeting-chat.tool-definition.js";

const MEETING_TRANSCRIPT_READY_TOPIC = "meeting.transcript.ready";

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

/** Emits a Space event when a shared meeting transcript is saved, waking any subscribed routines. */
export async function emitMeetingTranscriptReadyEvent(
  deps: {
    prisma: PrismaClient;
    jobs: JobPublisher;
    events: ThreadEvents;
  },
  session: { id: string; spaceId: string; userId: string; botId: string; platform: string },
  artifact: { id: string; name: string },
  botName?: string | null,
): Promise<void> {
  const subscriber = await deps.prisma.routine.findFirst({
    where: {
      spaceId: session.spaceId,
      userId: session.userId,
      active: true,
      bot: { userId: session.userId, archivedAt: null },
      subscriptions: { array_contains: [{ kind: "event" }] },
    },
    select: { id: true },
  });
  if (!subscriber) return;
  await emitSpaceEvent(
    deps,
    {
      spaceId: session.spaceId,
      botId: null,
      botName: botName || "Meeting",
      userId: session.userId,
    },
    {
      topic: MEETING_TRANSCRIPT_READY_TOPIC,
      data: {
        meetingId: session.id,
        botId: session.botId,
        platform: session.platform,
        artifactId: artifact.id,
        artifactName: artifact.name,
      },
      deliveryKey: `meeting-transcript-ready:${session.id}`,
      secrets: [],
    },
  );
}

/** Handles post-commit notifications for a newly saved shared meeting transcript. */
export async function onSharedMeetingTranscriptReady(
  deps: { prisma: PrismaClient; jobs: JobPublisher; events: ThreadEvents },
  session: { id: string; spaceId: string; userId: string; botId: string; platform: string },
  artifact: { id: string; name: string; mimeType: string; size: number },
  turns: ReadonlyArray<{ text: string }>,
  botName?: string | null,
): Promise<void> {
  if (turns.some(({ text }) => text.trim()))
    await bestEffort("send meeting recap", sendMeetingRecap(deps, session, artifact));
  await bestEffort(
    "emit meeting transcript ready event",
    emitMeetingTranscriptReadyEvent(deps, session, artifact, botName),
  );
}
