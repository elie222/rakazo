import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";

export type DelegatedRequestState =
  | "delivered"
  | "queued"
  | "in_progress"
  | "waiting_on_user"
  | "completed"
  | "failed"
  | "cancelled";

export type DelegatedRequestStatusResult =
  | {
      ok: true;
      requestRef: string;
      botId: string;
      status: DelegatedRequestState;
      /** True only when the teammate sent a `result` reply back; status/fyi updates never count. */
      hasFinalAnswer: boolean;
    }
  | {
      ok: false;
      error: "not_found" | "forbidden";
    };

export function mapRunStatusToDelegatedState(
  status: string | null | undefined,
): DelegatedRequestState {
  switch (status) {
    case "queued":
    case "leased":
      return "queued";
    case "running":
      return "in_progress";
    case "waiting_input":
    case "waiting_takeover":
      return "waiting_on_user";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return "delivered";
  }
}

/**
 * Checks whether a delegated `message_bot` request identified by `requestRef`
 * (the sender's outbound message id) was delivered, its current run status,
 * and whether a final `result` reply arrived.
 *
 * Scoped strictly to the calling run's space, user, thread, and sender bot id.
 * Never exposes the teammate's private transcript.
 */
export async function checkDelegatedRequestStatus(
  prisma: Pick<PrismaClient, "message" | "run">,
  caller: {
    spaceId: string;
    userId: string;
    threadId: string;
    botId: string;
  },
  requestRef: string,
): Promise<DelegatedRequestStatusResult> {
  const ref = requestRef.trim();
  if (!ref) return { ok: false, error: "not_found" };

  const outbound = await prisma.message.findFirst({
    where: {
      id: ref,
      threadId: caller.threadId,
      botId: caller.botId,
    },
    select: { id: true, blocks: true },
  });
  if (!outbound) return { ok: false, error: "not_found" };

  const sentBlock = storedMessageBlocks(outbound).find(
    (block) => block.kind === "bot_message_sent",
  );
  if (!sentBlock) return { ok: false, error: "forbidden" };

  const recipientBotId = sentBlock.toBotId;
  const recipientRun = await prisma.run.findFirst({
    where: {
      spaceId: caller.spaceId,
      userId: caller.userId,
      botId: recipientBotId,
      trigger: "bot_message",
      sourceMessage: {
        is: {
          blocks: {
            array_contains: [
              {
                kind: "bot_message_received",
                fromBotId: caller.botId,
                returnToMessageId: outbound.id,
              },
            ],
          },
        },
      },
    },
    orderBy: { createdAt: "desc" },
    select: { status: true },
  });

  const replies = await prisma.message.findMany({
    where: {
      threadId: caller.threadId,
      botId: caller.botId,
      role: "user",
      replyToMessageId: outbound.id,
    },
    select: { blocks: true },
  });
  const hasFinalAnswer = replies.some((reply) =>
    storedMessageBlocks(reply).some(
      (block) =>
        block.kind === "bot_message_received" &&
        block.fromBotId === recipientBotId &&
        block.intent === "result",
    ),
  );

  return {
    ok: true,
    requestRef: outbound.id,
    botId: recipientBotId,
    status: mapRunStatusToDelegatedState(recipientRun?.status),
    hasFinalAnswer,
  };
}
