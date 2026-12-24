import type { JobPublisher, RealtimeFanout } from "@rakazo/adapter-kit";
import { wakeRun } from "@rakazo/adapters";
import type { configuredMeetingMedia } from "@rakazo/adapters/meeting-media";
import { meetingTranscriptMessage } from "@rakazo/contracts";
import type { ThreadEvents } from "@rakazo/db";
import {
  ChangeLatch,
  memberHasModelAccess,
  readSpacePolicy,
  runAsSystem,
  runAsTenant,
  storedMessageBlocks,
  threadTopic,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { resolveThreadTarget } from "../../threads/thread-target.js";
import { createMeetingMedia, meetingVoiceReady } from "./meeting-media.js";

type MediaDeps = Parameters<typeof createMeetingMedia>[0];
/** How long one result request waits for the run's chat to change before the page asks again. */
const RESULT_WAIT_MS = 12_000;

export function meetingSpeechAllowed(
  bot: { speakInInternalMeetings: boolean; speakInExternalMeetings: boolean },
  bookings: readonly { internalMeeting: boolean }[],
) {
  // A pasted link has no booking. Every calendar sharing a bot must agree it is internal.
  return bookings.length > 0 && bookings.every((booking) => booking.internalMeeting)
    ? bot.speakInInternalMeetings
    : bot.speakInExternalMeetings;
}

export function appMeetingMedia(
  deps: Omit<
    MediaDeps,
    | "signingSecret"
    | "publicOrigin"
    | "loadSession"
    | "voiceReady"
    | "handOver"
    | "handedOverAnswer"
  > & {
    config: NonNullable<ReturnType<typeof configuredMeetingMedia>>;
    providerId: string;
    enabled: (spaceId: string) => boolean;
    billingEnabled: boolean;
    /** Without these, a meeting gets spoken replies only. */
    events?: ThreadEvents;
    jobs?: JobPublisher;
    realtime?: Pick<RealtimeFanout, "subscribe">;
  },
) {
  const { prisma, config, providerId, enabled, events, jobs, realtime } = deps;

  async function readAnswer(
    actor: Parameters<typeof runAsTenant>[0],
    botId: string,
    sessionId: string,
    runId: string,
  ) {
    return runAsTenant(actor, async () => {
      const run = await prisma.run.findFirst({
        where: { id: runId, botId, meetingSessionId: sessionId },
        select: { status: true, threadId: true },
      });
      if (!run || run.status === "failed" || run.status === "cancelled") {
        return { threadId: run?.threadId, answer: { pending: false, text: null } as const };
      }
      if (run.status !== "completed") {
        return { threadId: run.threadId, answer: { pending: true } as const };
      }
      const message = await prisma.message.findFirst({
        where: { threadId: run.threadId, role: "bot", runId },
        orderBy: { createdAt: "desc" },
        select: { id: true, blocks: true },
      });
      const text = message
        ? storedMessageBlocks(message)
            .flatMap((block) => (block.kind === "text" ? [block.text.trim()] : []))
            .filter(Boolean)
            .join(" ")
        : "";
      return { threadId: run.threadId, answer: { pending: false, text: text || null } as const };
    });
  }

  return createMeetingMedia({
    ...deps,
    ...config,
    ...(events &&
      jobs &&
      realtime && {
        // The request goes to the bot's own chat as meeting speech: its run gets only the Space's
        // meeting actions, and asks there before anything it changes or sends.
        handOver: async ({ actor, botId, sessionId }, task) => {
          const target = await resolveThreadTarget(prisma, actor, { botId });
          if (target.kind !== "bot") return undefined;
          const sent = await events.sendUserMessage({
            spaceId: actor.spaceId,
            threadId: target.threadId,
            botId,
            userId: actor.userId,
            authorUserId: actor.userId,
            blocks: [{ kind: "text", text: meetingTranscriptMessage(task.speech) }],
            prompt: task.prompt,
            trigger: "user",
            linkMessageToRun: true,
            // Its own run, marked in the send's transaction so it never starts unrestricted.
            allowParallelRun: true,
            claim: async (tx, { runId }) =>
              Boolean(
                runId &&
                  (await tx.run.update({
                    where: { id: runId },
                    data: { meetingSessionId: sessionId },
                  })),
              ),
          });
          if (!sent.runId) return undefined;
          await wakeRun(jobs, sent.runId);
          return sent.runId;
        },
        // Waits on the chat's change signal, so the page asks again only after a quiet spell.
        handedOverAnswer: async ({ actor, botId, sessionId }, runId, signal) => {
          const read = () => readAnswer(actor, botId, sessionId, runId);
          const first = await read();
          if (!first.answer.pending || !first.threadId) return first.answer;
          const latch = new ChangeLatch();
          const unsubscribe =
            (await bestEffort(
              "follow a meeting request's chat",
              realtime.subscribe(threadTopic(first.threadId), () => latch.notify()),
            )) ?? (async () => {});
          try {
            const deadline = Date.now() + RESULT_WAIT_MS;
            // The run may have ended before the subscription opened.
            let { answer } = await read();
            while (answer.pending && !signal.aborted && Date.now() < deadline) {
              const seen = latch.generation;
              await latch.waitForChange(seen, deadline - Date.now(), signal);
              if (latch.generation === seen) break;
              ({ answer } = await read());
            }
            return answer;
          } finally {
            await bestEffort("stop following a meeting request's chat", unsubscribe());
          }
        },
      }),
    voiceReady: async ({ actor, botId }, signal) =>
      (!deps.billingEnabled ||
        (await runAsTenant(actor, () => memberHasModelAccess(prisma, actor)))) &&
      (await meetingVoiceReady(deps, actor, botId, signal)),
    loadSession: async (id) => {
      const session = await runAsSystem("resolve signed meeting media", async () => {
        const row = await prisma.meetingSession.findFirst({
          where: {
            id,
            provider: providerId,
            status: { in: ["scheduled", "joining", "waiting", "joined"] },
            closedAt: null,
            expiresAt: { gt: new Date() },
            bot: { archivedAt: null },
            user: { deactivatedAt: null },
            space: { pausedAt: null },
          },
          select: {
            user: { select: { email: true } },
            userId: true,
            spaceId: true,
            botId: true,
            scheduledFor: true,
            bot: {
              select: { name: true, speakInInternalMeetings: true, speakInExternalMeetings: true },
            },
            status: true,
          },
        });
        if (!row || !enabled(row.spaceId)) return null;
        const member = await prisma.spaceMember.findUnique({
          where: { spaceId_userId: { spaceId: row.spaceId, userId: row.userId } },
          select: { id: true },
        });
        if (!member) return null;
        const bookings =
          config.voice &&
          row.scheduledFor &&
          row.bot.speakInInternalMeetings !== row.bot.speakInExternalMeetings
            ? await prisma.meetingCalendarBooking.findMany({
                where: { sessionId: id },
                select: { internalMeeting: true },
              })
            : [];
        const { meetingActions } = await readSpacePolicy(prisma, row.spaceId);
        return {
          ...row,
          voice: config.voice && meetingSpeechAllowed(row.bot, bookings),
          meetingActions,
        };
      });
      if (!session) return null;
      const actor = {
        spaceId: session.spaceId,
        userId: session.userId,
        email: session.user.email,
        isDeploymentOwner: false,
      };
      return {
        actor,
        botId: session.botId,
        botName: session.bot.name,
        admitted: session.status === "joined",
        voice: session.voice,
        meetingActions: session.meetingActions,
      };
    },
  });
}
