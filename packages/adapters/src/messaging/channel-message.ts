import type { JobPublisher } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { SendClaimLostError } from "@rakazo/db";
import { checkInBackground } from "../routines/event-check-job.js";
import type { RoutineEventJudge } from "../routines/routine-event-check.js";
import { needsEventCheck } from "../routines/routine-event-check.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { isLinkedChat } from "../threads/linked-chat-thread.js";
import { messagingMessageClientNonce } from "./intake/message-nonce.js";
import type { MessageRoutines, MessageTarget, RoutineMessage } from "./message-routines.js";
import { messageRoutines, routinesTookMessage, wakeMessageRoutines } from "./message-routines.js";

/** A group message for one member's bot. */
export type ChannelMessage = {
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
  const deliver = () => deliverChannelMessage(deps, message, matched);
  if (!needsEventCheck({ routines: { matched } })) return deliver();
  await checkInBackground(
    deps,
    {
      owner: target,
      key: `channel_message:${target.botId}:${event.provider}:${event.handle}`,
      stored: { kind: "channel_message", message },
    },
    deliver,
  );
}

/** Hands the message to the routines that take it, or else to the bot. */
export async function deliverChannelMessage(
  deps: ChannelMessageDeps,
  { target, event, turn }: ChannelMessage,
  matched?: MessageRoutines,
): Promise<void> {
  const clientNonce = messagingMessageClientNonce(event.provider, event.handle);
  if (await wakeMessageRoutines(deps, target, event, { matched, replyNonces: [clientNonce] }))
    return;
  if (!turn) return;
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
