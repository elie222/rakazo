import { MessageBlock } from "@rakazo/contracts";
import { redactSecrets, requestDeadline, withAbort } from "@rakazo/core";
import type { FinalizeRunInput, Prisma } from "@rakazo/db";
import {
  AssistantDeliveryError,
  AssistantNotSentError,
  executeAssistantChat,
} from "../../mcp/assistant-chat.js";
import { isUnverifiedSenderClientNonce } from "../../messaging/intake/message-nonce.js";
import type { RunHold } from "../lifecycle/run-attempt.js";
import { bindRunShutdown, publishRunStarted } from "../lifecycle/run-attempt.js";
import { watchRunLease } from "../lifecycle/run-lease-watch.js";
import { enqueueSteeringContinuation } from "../lifecycle/run-lifecycle.js";

const ASSISTANT_CHAT_TIMEOUT_MS = 6 * 60_000;
const ASSISTANT_CHAT_UNAVAILABLE = "This private assistant chat is unavailable.";
const ASSISTANT_CHAT_TEXT_REQUIRED = "This assistant chat only accepts plain text.";
const ASSISTANT_CHAT_UNCONFIRMED =
  "Delivery could not be verified. Check the connected chat before sending again.";
const ASSISTANT_CHAT_DISPATCHED =
  "A send request was accepted. Check the connected chat for the message and reply.";

export async function runAssistantChatTurn(hold: RunHold) {
  const { run, deps, runId, workerId, fence, lease } = hold;
  const attemptScope = {
    runId,
    taskId: run.taskId,
    attemptId: hold.attempt.id,
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    leaseOwner: workerId,
    leaseFence: fence,
  };
  const { externalChatId: serverId, externalChatRevision: revision, sourceMessageId } = run;
  const resumed = fence > 1;
  let result: FinalizeRunInput = {
    ...attemptScope,
    outcome: "failed",
    error: resumed ? ASSISTANT_CHAT_UNCONFIRMED : ASSISTANT_CHAT_UNAVAILABLE,
  };
  if (
    serverId &&
    revision != null &&
    sourceMessageId &&
    run.trigger === "user" &&
    !run.routineId &&
    !run.delegatedFromRunId &&
    run.checkpoint === null
  ) {
    const controller = new AbortController();
    hold.abort.controller = controller;
    bindRunShutdown(hold, deps.shutdownSignal);
    const deadline = requestDeadline(
      ASSISTANT_CHAT_TIMEOUT_MS,
      ASSISTANT_CHAT_UNCONFIRMED,
      controller.signal,
    );
    const leaseScope = (): Prisma.RunWhereUniqueInput => ({
      id: runId,
      status: "running",
      leaseOwner: workerId,
      leaseFence: fence,
      leaseExpiresAt: { gt: new Date() },
    });
    const watch = watchRunLease(deps, runId, async (active) => {
      const current = await deps.prisma.run.findUnique({
        where: leaseScope(),
        select: { id: true },
      });
      if (!current && active()) {
        lease.valid = false;
        controller.abort();
      }
    });
    const { userId, spaceId, botId, threadId } = run;
    const sourceScope = (): Prisma.MessageWhereUniqueInput => ({
      id: sourceMessageId,
      threadId,
      externalChat: true,
      role: "user",
      botId: null,
      authorUserId: userId,
      replyToMessageId: null,
      replyQuote: null,
      nativeCalendarSessionId: null,
      externalTranscriptFor: { is: null },
      sourceRuns: {
        some: {
          ...leaseScope(),
          trigger: "user",
          routineId: null,
          delegatedFromRunId: null,
          userId,
          spaceId,
          botId,
          threadId,
          externalChatId: serverId,
          externalChatRevision: revision,
          bot: {
            userId,
            spaceId,
            archivedAt: null,
            conversationMode: "private",
            externalChatId: serverId,
            externalChatRevision: revision,
          },
          thread: {
            userId,
            spaceId,
            memberUserId: userId,
            memberBotId: botId,
            botId: null,
            groupId: null,
            externalConversationId: null,
            sideChatOfMessageId: null,
            helperBotId: null,
          },
        },
      },
    });
    let dispatched = false;
    try {
      const source = await withAbort(
        deps.prisma.message.findUnique({
          where: sourceScope(),
          select: { id: true, blocks: true, clientNonce: true, replyQuotes: true },
        }),
        deadline.signal,
      );
      if (source && !source.replyQuotes && !isUnverifiedSenderClientNonce(source.clientNonce)) {
        const text = plainChatText(source.blocks);
        if (text === undefined) {
          if (!resumed)
            result = { ...attemptScope, outcome: "failed", error: ASSISTANT_CHAT_TEXT_REQUIRED };
        } else {
          await publishRunStarted(hold);
          deadline.signal.throwIfAborted();
          dispatched = true;
          result = { ...attemptScope, outcome: "failed", error: ASSISTANT_CHAT_UNCONFIRMED };
          const reply = await withAbort(
            executeAssistantChat({
              prisma: deps.prisma,
              connector: deps.connector,
              serverId,
              revision,
              userId,
              spaceId,
              botId,
              runId,
              sourceMessageId,
              text,
              signal: deadline.signal,
            }),
            deadline.signal,
          );
          const current = await withAbort(
            deps.prisma.message.findUnique({ where: sourceScope(), select: { id: true } }),
            deadline.signal,
          );
          if (current) {
            result = {
              ...attemptScope,
              outcome: "completed",
              blocks: [{ kind: "text", text: redactSecrets(reply, hold.secrets) }],
              markUnread: true,
            };
          }
        }
      }
    } catch (error) {
      if (error instanceof AssistantDeliveryError) {
        result = {
          ...attemptScope,
          outcome: "failed",
          error: error.delivery === "denied" ? "The send was declined." : ASSISTANT_CHAT_DISPATCHED,
        };
      } else if (
        !resumed &&
        !deadline.signal.aborted &&
        (!dispatched || error instanceof AssistantNotSentError)
      ) {
        result = {
          ...attemptScope,
          outcome: "failed",
          retryable: true,
          error: "Nothing was sent. Check the assistant connection and try again.",
        };
      }
    } finally {
      deadline.dispose();
      await watch.stop();
    }
  }
  if (!lease.valid || deps.shutdownSignal?.aborted) return;
  const finalized = await deps.events.finalizeRun(result);
  if (finalized) {
    hold.stopHeartbeatAfterCompletion();
    await enqueueSteeringContinuation(deps, finalized.continuationRunId);
  }
}

function plainChatText(blocks: unknown): string | undefined {
  if (!Array.isArray(blocks) || blocks.length !== 1) return;
  const block = MessageBlock.safeParse(blocks[0]).data;
  if (block?.kind === "text" && block.text.trim() && !block.peerInline) return block.text;
}
