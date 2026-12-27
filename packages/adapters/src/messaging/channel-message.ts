import type { JobPublisher } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  accountDeactivated,
  isSharedBotIdentity,
  SendClaimLostError,
  spacePaused,
} from "@rakazo/db";
import { checkInBackground } from "../routines/event-check-job.js";
import type { RoutineEventJudge } from "../routines/routine-event-check.js";
import { needsEventCheck } from "../routines/routine-event-check.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { isLinkedChat, linkedChatThread } from "../threads/linked-chat-thread.js";
import { messagingMessageClientNonce } from "./intake/message-nonce.js";
import type { MessageRoutines, MessageTarget, RoutineMessage } from "./message-routines.js";
import { messageRoutines, routinesTookMessage, wakeMessageRoutines } from "./message-routines.js";

/** Where a group message reaches a member's bot; null for one it does not reach. */
export async function channelTarget(
  prisma: PrismaClient,
  identityId: string,
): Promise<MessageTarget | null> {
  const identity = await prisma.messagingIdentity.findUnique({ where: { id: identityId } });
  if (!identity || (await accountDeactivated(prisma, identity.userId))) return null;
  if (await spacePaused(prisma, identity.spaceId)) return null;
  // A group never reaches a private bot: its chats are each one member's own.
  if (!(await isSharedBotIdentity(prisma, identity))) return null;
  const thread = await linkedChatThread(prisma, identity);
  if (!thread || thread.memberUserId) return null;
  const { spaceId, userId, botId } = identity;
  return { spaceId, userId, botId, threadId: thread.id };
}

/** Whether a group message would still reach its member's chat, as it did when it came. */
async function stillReaches(
  prisma: PrismaClient,
  { member, target }: ChannelMessage,
): Promise<boolean> {
  const approved = await prisma.messagingChannelMember.count({
    where: { ...member, status: "approved" },
  });
  if (!approved) return false;
  return (await channelTarget(prisma, member.identityId))?.threadId === target.threadId;
}

/** A group message for one member's bot. */
export type ChannelMessage = {
  member: { channelId: string; identityId: string };
  target: MessageTarget;
  event: RoutineMessage;
  /** What the bot reads when no routine takes the message; absent for one without words. */
  turn?: { block: MessageBlock; prompt: string };
};

type ChannelMessageDeps = {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "sendUserMessage">;
  jobs: Pick<JobPublisher, "enqueue" | "enqueueIn" | "cancel" | "cancelIn">;
  eventJudge?: RoutineEventJudge;
};

/** Gives a group message to one member's bot; the next member never waits for a check of it. */
export async function receiveChannelMessage(
  deps: ChannelMessageDeps,
  message: ChannelMessage,
): Promise<void> {
  const { target, event } = message;
  const matched = await messageRoutines(deps.prisma, target, event);
  if (!needsEventCheck({ routines: { matched } }))
    return deliverChannelMessage(deps, message, matched);
  await checkInBackground(
    deps,
    {
      owner: target,
      key: `channel_message:${target.botId}:${event.provider}:${event.handle}`,
      stored: { kind: "channel_message", message },
    },
    () => deliverChannelMessage(deps, message),
  );
}

/**
 * Hands the message to the routines that take it, or else to the bot. Without `matched`, just looked
 * up for it, time has passed since it came: it reaches its member only if it still would.
 */
export async function deliverChannelMessage(
  deps: ChannelMessageDeps,
  message: ChannelMessage,
  matched?: MessageRoutines,
): Promise<void> {
  const { target, event, turn } = message;
  const clientNonce = messagingMessageClientNonce(event.provider, event.handle);
  const mayStart = async () => Boolean(matched) || stillReaches(deps.prisma, message);
  const replyNonces = [clientNonce];
  if (await wakeMessageRoutines(deps, target, event, { matched, mayStart, replyNonces })) return;
  if (!turn || !(await mayStart())) return;
  try {
    const sent = await deps.events.sendUserMessage({
      spaceId: target.spaceId,
      threadId: target.threadId,
      botId: target.botId,
      userId: target.userId,
      blocks: [turn.block],
      prompt: turn.prompt,
      trigger: "messaging",
      clientNonce,
      // Read again under the bot's lock: a switch to private chats since then keeps it out.
      claim: async (tx) =>
        (await isLinkedChat(tx, target)) && !(await routinesTookMessage(tx, target, event)),
    });
    if (sent.runId) await wakeRun(deps.jobs, sent.runId);
  } catch (error) {
    if (!(error instanceof SendClaimLostError)) throw error;
  }
}
