import type { BotMessageIntent, MessageBlock } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  BOT_MESSAGE_MAX_LENGTH,
  BOT_MESSAGE_TOO_LONG,
  botMessageContext,
  botMessageDeliveryNote,
  botMessageFailureAfterResult,
  botMessageHopExhausted,
  botMessageWaitingText,
  buildBotMessageWakePrompt,
  clampBotMessage,
  isQuietPeerRequest,
  isQuietPeerUpdate,
  isToolActivityBlock,
  nextBotMessageHop,
  resolveBotAddress,
  retry,
  sanitizeMessagingLabel,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  ensureMemberThread,
  isPrivateBot,
  isUniqueViolation,
  privateMemberOfRun,
  readMessageBlocks,
  spaceTakesWork,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withTransactionRetry,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { runLeaseFor } from "../runs/assembly/run-messages.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";

/**
 * The hop the current run sits at, read back from the message that woke this
 * bot. A run a person started carries no bot message, so it starts at 0.
 */
export async function currentBotMessageHop(
  prisma: PrismaClient,
  sourceMessageId: string | null | undefined,
): Promise<number> {
  if (!sourceMessageId) return 0;
  const source = await prisma.message.findUnique({
    where: { id: sourceMessageId },
    select: { blocks: true },
  });
  const blocks = source ? storedMessageBlocks({ id: sourceMessageId, blocks: source.blocks }) : [];
  return botMessageContext(blocks)?.hop ?? 0;
}

export async function loadBotMessageContext(
  prisma: PrismaClient,
  sourceMessageId: string | null | undefined,
) {
  if (!sourceMessageId) return undefined;
  const source = await prisma.message.findUnique({
    where: { id: sourceMessageId },
    select: {
      blocks: true,
      threadId: true,
      seq: true,
      replyTo: { select: { id: true, blocks: true } },
    },
  });
  const context = botMessageContext(
    source ? storedMessageBlocks({ id: sourceMessageId, blocks: source.blocks }) : [],
  );
  if (!context) return undefined;
  const replyBlocks = source?.replyTo ? storedMessageBlocks(source.replyTo) : [];
  const repliedTo = replyBlocks.find(
    (block): block is Extract<MessageBlock, { kind: "bot_message_sent" }> =>
      block.kind === "bot_message_sent" && block.toBotId === context.fromBotId,
  );
  // A request or question of this bot the delivery answers, such as a question about it.
  const repliesToOwnRequest =
    repliedTo !== undefined &&
    (repliedTo.intent === undefined ||
      repliedTo.intent === "request" ||
      repliedTo.intent === "question");
  const reportUpdate =
    (context.intent === "result" || context.intent === "status") &&
    (repliesToOwnRequest ||
      // A late result may have no link or reply to an interim update. Keep it visible if
      // it answers a request or when the available receipts cannot rule one out.
      (source !== null &&
        (await findOpenRequestTo(prisma, source.threadId, context.fromBotId, {
          beforeSeq: source.seq,
        })) !== "none"));
  const repliesToRequest = reportUpdate || (context.intent === "fyi" && repliesToOwnRequest);
  return {
    ...context,
    repliesToRequest,
    repliesToOwnRequest,
    repliesToOwnUpdate: isQuietPeerUpdate(repliedTo?.intent),
  };
}

/** How many peer receipts to inspect per history read while holding the delivery lock. */
const OPEN_REQUEST_LOOKBACK = 100;
const DELIVERY_ACTIVITY_LOOKBACK = 100;
type OpenRequest = { id: string } | "none" | "unrelated" | "unknown";

/**
 * Find the latest outstanding request to the peer. Explicit result links settle their own
 * requests; each older unlinked result settles at most one preceding request.
 */
async function findOpenRequestTo(
  prisma: Pick<PrismaClient, "message" | "run">,
  threadId: string,
  peerBotId: string,
  {
    beforeSeq,
    requestId,
    returningFyiText,
  }: { beforeSeq?: number; requestId?: string; returningFyiText?: string } = {},
): Promise<OpenRequest> {
  const recent = await prisma.message.findMany({
    where: {
      threadId,
      seq: beforeSeq === undefined ? undefined : { lt: beforeSeq },
      OR: [
        { blocks: { array_contains: [{ kind: "bot_message_sent" }] } },
        { blocks: { array_contains: [{ kind: "bot_message_received" }] } },
      ],
    },
    orderBy: { seq: "desc" },
    take: OPEN_REQUEST_LOOKBACK + 1,
    select: { id: true, blocks: true, replyToMessageId: true },
  });
  const answered = new Set<string>();
  let unlinkedResults = 0;
  const priorFyiIds = new Set<string>();
  const truncated = recent.length > OPEN_REQUEST_LOOKBACK;
  const isRequestToPeer = (block: MessageBlock) =>
    block.kind === "bot_message_sent" &&
    block.toBotId === peerBotId &&
    isQuietPeerRequest(block.intent);
  const recordPeerReceipts = (
    message: { id: string; replyToMessageId: string | null },
    blocks: readonly MessageBlock[],
  ) => {
    for (const block of blocks) {
      if (block.kind === "bot_message_received" && block.fromBotId === peerBotId) {
        if (
          returningFyiText !== undefined &&
          block.intent === "fyi" &&
          block.text === returningFyiText &&
          requestId !== undefined &&
          message.replyToMessageId === requestId
        ) {
          priorFyiIds.add(message.id);
        }
        if (block.intent === "result") {
          if (message.replyToMessageId) answered.add(message.replyToMessageId);
          else unlinkedResults += 1;
        }
      }
    }
  };
  let openRequestId: string | undefined;
  for (const message of recent.slice(0, OPEN_REQUEST_LOOKBACK)) {
    const { blocks, intact } = readMessageBlocks(message);
    if (!intact) return "unknown";
    recordPeerReceipts(message, blocks);
    if (blocks.some(isRequestToPeer)) {
      const explicitlyAnswered = answered.has(message.id);
      const open = !explicitlyAnswered && unlinkedResults === 0;
      if (message.id === requestId || (requestId === undefined && open)) {
        if (!open) return "none";
        openRequestId = message.id;
        break;
      }
      if (!explicitlyAnswered && unlinkedResults > 0) unlinkedResults -= 1;
    }
    if (message.id === requestId) return "unrelated";
  }

  if (openRequestId === undefined) {
    if (!truncated) return requestId === undefined ? "none" : "unrelated";
    if (requestId === undefined) return "unknown";
    if (answered.has(requestId)) return "none";
    // A request linked by this exchange stays reachable after newer receipts fill the scan.
    const request = await prisma.message.findUnique({
      where: { id: requestId, threadId },
      select: {
        id: true,
        blocks: true,
        replies: {
          where: { threadId, blocks: { array_contains: [{ kind: "bot_message_received" }] } },
          orderBy: { seq: "desc" },
          take: OPEN_REQUEST_LOOKBACK + 1,
          select: { id: true, blocks: true, replyToMessageId: true },
        },
      },
    });
    if (!request) return "unrelated";
    const { blocks, intact } = readMessageBlocks(request);
    if (!intact) return "unknown";
    if (!blocks.some(isRequestToPeer)) return "unrelated";
    for (const reply of request.replies.slice(0, OPEN_REQUEST_LOOKBACK)) {
      const receipt = readMessageBlocks(reply);
      if (!receipt.intact) return "unknown";
      recordPeerReceipts(reply, receipt.blocks);
    }
    if (answered.has(requestId)) return "none";
    if (unlinkedResults > 0 || request.replies.length > OPEN_REQUEST_LOOKBACK) return "unknown";
    openRequestId = request.id;
  }

  const priorRelay =
    priorFyiIds.size > 0
      ? await prisma.run.findFirst({
          where: {
            threadId,
            sourceMessageId: { in: [...priorFyiIds] },
            trigger: "bot_message",
            status: { in: [...ACTIVE_RUN_STATUSES, "completed"] },
          },
          select: { id: true },
        })
      : null;
  return priorRelay ? "none" : { id: openRequestId };
}

// A first FYI is not an answer. For a later reply, its originating run can still identify
// the exact request that started the exchange.
async function requestBehindInitialFyi(
  prisma: Pick<PrismaClient, "message" | "run">,
  source: { id: string; blocks: Prisma.JsonValue },
  delegate: { botId: string; threadId: string },
  requesterId: string,
): Promise<string | undefined> {
  const { blocks, intact } = readMessageBlocks(source);
  const receipt = botMessageContext(blocks);
  if (!intact || receipt?.intent !== "fyi" || receipt.fromBotId !== delegate.botId) return;
  if (!receipt.returnToMessageId) return;
  const sent = await prisma.message.findUnique({
    where: {
      id: receipt.returnToMessageId,
      threadId: delegate.threadId,
      botId: delegate.botId,
      role: "bot",
    },
    select: { runId: true },
  });
  if (!sent?.runId) return;
  const origin = await prisma.run.findFirst({
    where: {
      id: sent.runId,
      threadId: delegate.threadId,
      botId: delegate.botId,
      trigger: "bot_message",
      sourceMessage: { threadId: delegate.threadId, role: "user" },
    },
    select: { sourceMessage: { select: { id: true, blocks: true } } },
  });
  if (!origin?.sourceMessage) return;
  const requestBlocks = readMessageBlocks(origin.sourceMessage);
  const request = botMessageContext(requestBlocks.blocks);
  if (
    requestBlocks.intact &&
    request?.fromBotId === requesterId &&
    isQuietPeerRequest(request.intent)
  ) {
    return request.returnToMessageId;
  }
}

/** Bots named in a resolution error; a large Space must not turn one tool result into a wall. */
const REACHABLE_BOTS_MAX = 12;

/**
 * What a failed lookup could have used instead. The candidates are already loaded for the
 * lookup, and a bare "no bot found" leaves a weaker model retrying the same name or reporting
 * the tool broken. Bots without a chat cannot be delivered to, and a bot cannot message
 * itself, so neither is offered.
 */
export function unresolvedBotError(
  candidates: readonly { id: string; name: string; thread: unknown }[],
  senderId: string,
): string {
  const reachable = candidates.filter((bot) => bot.id !== senderId && bot.thread);
  if (reachable.length === 0) {
    return "no bot found with that id or name. No other bot in this space has a chat to message";
  }
  const listed = reachable
    .slice(0, REACHABLE_BOTS_MAX)
    .map((bot) => `${sanitizeMessagingLabel(bot.name)} (${bot.id})`);
  const hidden = reachable.length - listed.length;
  return `no bot found with that id or name. Bots reachable from this space (use bot_id): ${listed.join("; ")}${
    hidden > 0 ? `; and ${hidden} more` : ""
  }`;
}

/**
 * The chat a bot's message lands in. A member's private chat reaches only the same member's
 * private chat with another private bot, so neither side's conversation leaks to the other.
 */
async function botMessageRoute(
  prisma: Pick<PrismaClient, "thread" | "message">,
  run: { spaceId: string; threadId: string; sourceMessageId?: string | null },
  target: { id: string; name: string; conversationMode: string; thread: { id: string } | null },
): Promise<{ error: string } | { threadId: string; memberUserId: string | null }> {
  const source = await prisma.thread.findUnique({
    where: { id: run.threadId },
    select: { memberUserId: true, helperBotId: true },
  });
  const member = source
    ? await privateMemberOfRun(prisma, { sourceMessageId: run.sourceMessageId ?? null }, source)
    : null;
  if (isPrivateBot(target) !== (member !== null)) {
    return {
      error: member
        ? `this chat is private, so it can only message bots that keep a private chat with each member, and ${target.name} does not`
        : `${target.name} keeps a private chat with each member, so only a member's own private chat can message it`,
    };
  }
  if (member) {
    const threadId = await ensureMemberThread(prisma, {
      spaceId: run.spaceId,
      userId: member,
      botId: target.id,
    });
    return { threadId, memberUserId: member };
  }
  if (!target.thread) return { error: `${target.name} has no chat to deliver to` };
  return { threadId: target.thread.id, memberUserId: null };
}

function quietReplyNonce(runId: string): string {
  return `bot-quiet-reply:${runId}`;
}

export async function messageBot(
  deps: Pick<ExecutorDeps, "prisma" | "events" | "jobs" | "runLease">,
  run: {
    id: string;
    spaceId: string;
    threadId: string;
    botId: string;
    userId: string;
    sourceMessageId?: string | null;
  },
  sender: { id: string; name: string },
  input: {
    bot_id?: string;
    confirm_name?: string;
    message: string;
    intent?: BotMessageIntent;
    deliveryKey?: string;
    /** Attachments filed under the recipient's chat, shown there and copied to its computer. */
    files?: Array<Extract<MessageBlock, { kind: "image" | "file" }>>;
    /** Validated shared-computer paths listed in the message rather than attached as blocks. */
    hasSharedFiles?: boolean;
  },
  /** An automatic return to the requester, with the sender's expected run status. */
  options?: { returnFrom?: "running" | "ended" | "waiting"; forceUnread?: boolean },
) {
  const message = String(input.message ?? "").trim();
  if (!message) return { ok: false as const, error: "message is required" };
  if (message.length > BOT_MESSAGE_MAX_LENGTH) {
    return { ok: false as const, error: BOT_MESSAGE_TOO_LONG };
  }

  const sourceContext = await loadBotMessageContext(deps.prisma, run.sourceMessageId);
  const intent = input.intent ?? "request";
  const hop = nextBotMessageHop(sourceContext?.hop);

  const candidates = await deps.prisma.bot.findMany({
    where: { spaceId: run.spaceId, archivedAt: null },
    select: { id: true, name: true, conversationMode: true, thread: { select: { id: true } } },
  });
  const target = resolveBotAddress(candidates, {
    botId: input.bot_id,
    name: input.confirm_name,
  });
  if (!target) {
    return { ok: false as const, error: unresolvedBotError(candidates, sender.id) };
  }
  if (target.id === sender.id) return { ok: false as const, error: "a bot cannot message itself" };
  const route = await botMessageRoute(deps.prisma, run, target);
  if ("error" in route) return { ok: false as const, error: route.error };
  const returnFrom = options?.returnFrom;
  const returnsToSender =
    returnFrom !== undefined &&
    (intent === "result" || intent === "status") &&
    (sourceContext?.intent === undefined ||
      sourceContext.intent === "request" ||
      sourceContext.intent === "question") &&
    sourceContext?.fromBotId === target.id;
  if (botMessageHopExhausted(hop) && !returnsToSender) {
    return {
      ok: false as const,
      error:
        "bot-to-bot message limit reached for this chain; report back to the user instead of messaging another bot",
    };
  }

  const targetThreadId = route.threadId;

  // A tool call can be re-executed after a lease expiry, so a delivery has to be
  // replayable: without this the recipient is messaged twice and woken twice.
  const deliveryKey = input.deliveryKey ? `bot-message:${input.deliveryKey}` : undefined;
  const replayed = () =>
    ({
      ok: true as const,
      botId: target.id,
      name: target.name,
      delivered: message,
      replayed: true as const,
      note: `Already sent to ${target.name} in this turn; it was not sent again.`,
    }) as const;

  const files = input.files ?? [];
  const hasFiles = files.length > 0 || input.hasSharedFiles === true;
  const quietSource = isQuietPeerUpdate(sourceContext?.intent);
  const returningUpdate =
    returnFrom === undefined &&
    sourceContext?.fromBotId === target.id &&
    sourceContext.repliesToOwnUpdate &&
    quietSource &&
    isQuietPeerUpdate(intent);
  const returningFyi = intent === "fyi" && returningUpdate;
  const proposedReplyTo =
    sourceContext?.fromBotId === target.id && (intent !== "fyi" || quietSource)
      ? sourceContext.returnToMessageId
      : undefined;
  const outboundBlock: MessageBlock = {
    kind: "bot_message_sent",
    toBotId: target.id,
    toBotName: target.name,
    text: message,
    intent,
    ...(options?.forceUnread ? { markUnread: true } : {}),
  };

  let committed:
    | {
        ok: true;
        runId: string | undefined;
        targetEventSeq: number;
        senderEventSeq: number;
      }
    | {
        ok: false;
        error: string;
      }
    | {
        ok: true;
        replayed: true;
      };
  try {
    committed = await withTransactionRetry(() =>
      deps.prisma.$transaction(async (tx) => {
        if (!(await spaceTakesWork(tx, run.spaceId)))
          return { ok: false as const, error: "this Space is being deleted" };
        for (const threadId of [run.threadId, targetThreadId].sort()) {
          await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
        }
        // Claim the delivery key inside the transaction so a concurrent retry
        // either sees the winner or loses on the unique (threadId, clientNonce).
        if (deliveryKey) {
          const already = await tx.message.findUnique({
            where: { threadId_clientNonce: { threadId: targetThreadId, clientNonce: deliveryKey } },
            select: { id: true },
          });
          if (already) return { ok: true as const, replayed: true as const };
        }

        const senderStillRunning = await tx.run.findFirst({
          where: {
            id: run.id,
            spaceId: run.spaceId,
            threadId: run.threadId,
            botId: run.botId,
            userId: run.userId,
            status:
              returnFrom === "ended"
                ? { in: ["completed", "failed", "cancelled"] }
                : returnFrom === "waiting"
                  ? "waiting_input"
                  : "running",
          },
          select: { id: true },
        });
        if (!senderStillRunning)
          return { ok: false as const, error: "source run is no longer active" };

        // Re-read the target inside the transaction: it can be archived between
        // resolving it above and committing here.
        const stillAddressable = await tx.bot.findFirst({
          where: {
            id: target.id,
            spaceId: run.spaceId,
            archivedAt: null,
          },
          select: { id: true, conversationMode: true },
        });
        if (!stillAddressable)
          return { ok: false as const, error: `${target.name} is no longer available` };
        // The bot can switch between shared and private chats since the route was chosen.
        if (isPrivateBot(stillAddressable) !== (route.memberUserId !== null))
          return {
            ok: false as const,
            error: `${target.name} changed how it keeps chats; try again`,
          };

        // Echo into the sender's chat in the same transaction so a failed notify
        // cannot leave one side delivered and the other blank.
        const outbound = await createThreadMessageInTransaction(tx, {
          threadId: run.threadId,
          role: "bot",
          blocks: [outboundBlock],
          botId: run.botId,
          runId: run.id,
          clientNonce: returnFrom === "running" ? quietReplyNonce(run.id) : undefined,
          markUnread: options?.forceUnread === true,
          allowCancelledRun: returnFrom === "ended",
          lease: runLeaseFor(deps, run.id),
        });
        // The peer may have cleared its chat since sending the update that woke this run.
        const peerReply = proposedReplyTo
          ? await tx.message.findUnique({
              where: { id: proposedReplyTo, threadId: targetThreadId },
              select: { id: true, runId: true },
            })
          : null;
        const replyToPeer = peerReply?.id;
        // Prefer the request evidenced by the incoming update's own exchange.
        const peerRun =
          returningUpdate && peerReply?.runId
            ? await tx.run.findFirst({
                where: {
                  id: peerReply.runId,
                  threadId: targetThreadId,
                  botId: target.id,
                  trigger: "bot_message",
                  sourceMessage: { threadId: targetThreadId },
                },
                select: {
                  sourceMessage: { select: { id: true, blocks: true, replyToMessageId: true } },
                },
              })
            : null;
        const peerSource = peerRun?.sourceMessage;
        const requestId = peerSource
          ? (peerSource.replyToMessageId ??
            (await requestBehindInitialFyi(tx, peerSource, run, target.id)))
          : undefined;
        // An interim update's link must not mask the original request the delivery answers.
        const repliesToRequest =
          replyToPeer !== undefined &&
          (sourceContext?.intent === undefined ||
            sourceContext.intent === "request" ||
            sourceContext.intent === "question");
        const linkedRequest =
          requestId !== undefined
            ? await findOpenRequestTo(tx, targetThreadId, sender.id, {
                requestId,
                returningFyiText: returningFyi && !hasFiles ? message : undefined,
              })
            : "unrelated";
        const openRequest =
          linkedRequest === "unrelated" &&
          !repliesToRequest &&
          (intent === "result" || intent === "status")
            ? await findOpenRequestTo(tx, targetThreadId, sender.id)
            : linkedRequest;
        const inferredRequestId = typeof openRequest === "object" ? openRequest.id : undefined;
        const replyToMessageId = inferredRequestId ?? replyToPeer;
        // Keep the message in both chats, but don't wake the same peer to answer an
        // update to an update. Requests, their answers and attachments still wake the peer.
        const stopUpdateLoop =
          returningUpdate &&
          !hasFiles &&
          inferredRequestId === undefined &&
          !(await runTurnedToUser(tx, run, {
            includeQueuedMessages: false,
            messageLimit: DELIVERY_ACTIVITY_LOOKBACK,
          }));
        const markUnread =
          options?.forceUnread === true ||
          (openRequest === "unknown" && (stopUpdateLoop || returningFyi));
        const inboundBlock: MessageBlock = {
          kind: "bot_message_received",
          fromBotId: sender.id,
          fromBotName: sender.name,
          text: message,
          hop,
          intent,
          returnToMessageId: outbound.id,
          ...(input.hasSharedFiles ? { hasSharedFiles: true } : {}),
          ...(markUnread ? { markUnread: true } : {}),
        };
        const inbound = await createThreadMessageInTransaction(tx, {
          threadId: targetThreadId,
          role: "user",
          blocks: [inboundBlock, ...files],
          replyToMessageId,
          clientNonce: deliveryKey,
          markUnread,
        });
        let nextRunId: string | undefined;
        if (!stopUpdateLoop) {
          const inReplyTo =
            repliesToRequest || inferredRequestId ? "request" : replyToPeer ? "message" : undefined;
          const prompt = buildBotMessageWakePrompt({
            from: sender,
            text: message,
            intent,
            inReplyTo,
            alwaysShown: openRequest === "unknown",
          });
          const recipient = {
            spaceId: run.spaceId,
            botId: target.id,
            threadId: targetThreadId,
            userId: run.userId,
            status: "queued",
          };
          const task = await tx.task.create({ data: { ...recipient, prompt } });
          const nextRun = await tx.run.create({
            data: {
              ...recipient,
              taskId: task.id,
              trigger: "bot_message",
              sourceMessageId: inbound.id,
            },
            select: { id: true },
          });
          nextRunId = nextRun.id;
          await tx.message.update({ where: { id: inbound.id }, data: { runId: nextRunId } });
        }
        const inboundEvent = await appendEventInTransaction(tx, {
          spaceId: run.spaceId,
          threadId: targetThreadId,
          botId: target.id,
          type: "thread.message.created",
          runId: nextRunId,
          payload: {
            messageId: inbound.id,
            seq: inbound.seq,
            role: "user",
            blocks: [inboundBlock, ...files],
            replyToMessageId,
          },
        });
        const outboundEvent = await appendEventInTransaction(tx, {
          spaceId: run.spaceId,
          threadId: run.threadId,
          botId: run.botId,
          type: "thread.message.created",
          runId: run.id,
          allowCancelledRun: returnFrom === "ended",
          lease: runLeaseFor(deps, run.id),
          payload: {
            messageId: outbound.id,
            // Quiet sends do not anchor the New divider in a live chat.
            ...(options?.forceUnread ? { seq: outbound.seq } : {}),
            role: "bot",
            blocks: [outboundBlock],
          },
        });
        return {
          ok: true as const,
          runId: nextRunId,
          targetEventSeq: inboundEvent.seq,
          senderEventSeq: outboundEvent.seq,
        };
      }, THREAD_LOCK_TRANSACTION_OPTIONS),
    );
  } catch (error) {
    // Two concurrent retries can both miss the in-transaction lookup; the
    // loser hits the unique key. Treat that as a successful replay.
    if (deliveryKey && isUniqueViolation(error)) {
      const winner = await deps.prisma.message.findUnique({
        where: { threadId_clientNonce: { threadId: targetThreadId, clientNonce: deliveryKey } },
        select: { id: true },
      });
      if (winner) return replayed();
    }
    throw error;
  }
  if ("replayed" in committed) return replayed();
  if (!committed.ok) return committed;

  await deps.events.notify(targetThreadId, committed.targetEventSeq);
  await deps.events.notify(run.threadId, committed.senderEventSeq);
  if (committed.runId) {
    await wakeRun(deps.jobs, committed.runId);
  } else {
    getLogger().info("bot_message.reply_loop_stopped", { runId: run.id, hop });
  }
  return {
    ok: true as const,
    botId: target.id,
    name: target.name,
    delivered: message,
    note: botMessageDeliveryNote(target.name, committed.runId !== undefined),
  };
}

type DelegatedRun = {
  id: string;
  spaceId: string;
  threadId: string;
  botId: string;
  userId: string;
  sourceMessageId?: string | null;
};

/** The bot that handed this run its request or question, while it can still take a reply. */
async function requesterBotId(
  prisma: PrismaClient,
  run: DelegatedRun,
): Promise<string | undefined> {
  const source = await loadBotMessageContext(prisma, run.sourceMessageId);
  if (!source) return undefined;
  const sourceIntent = source.intent ?? "request";
  if (sourceIntent !== "request" && sourceIntent !== "question") return undefined;
  // messageBot reaches only active bots of this space, so an archived or deleted
  // requester can never take the reply.
  const requester = await prisma.bot.findFirst({
    where: { id: source.fromBotId, spaceId: run.spaceId, archivedAt: null },
    select: { id: true },
  });
  return requester?.id;
}

/**
 * Whether a bot_message run turned to the user, which keeps its turn in the chat: a message the
 * user sent while it worked, or a question, approval, file or update it posted there. A result
 * already sent to the requester also keeps the final reply, unless it is the same answer an
 * earlier attempt automatically returned.
 */
async function runTurnedToUser(
  prisma: Pick<PrismaClient, "message" | "steeringMessage">,
  run: DelegatedRun,
  {
    quietReply,
    includeQueuedMessages = true,
    messageLimit,
  }: {
    quietReply?: { requesterId: string; text: string };
    includeQueuedMessages?: boolean;
    messageLimit?: number;
  } = {},
): Promise<boolean> {
  const steered = await prisma.steeringMessage.findFirst({
    where: { runId: run.id, claimedAt: { not: null } },
    select: { id: true },
  });
  if (steered) return true;
  const posted = await prisma.message.findMany({
    where: {
      threadId: run.threadId,
      runId: run.id,
      OR: [
        { role: "bot" },
        {
          role: "user",
          authorUserId: { not: null },
          // Queued composer messages can carry runId purely for transcript display.
          ...(includeQueuedMessages ? {} : { steeringMessages: { none: {} } }),
        },
      ],
    },
    select: { id: true, role: true, blocks: true, clientNonce: true },
    take: messageLimit === undefined ? undefined : messageLimit + 1,
  });
  // Incomplete history cannot establish that it is safe to skip a wakeup.
  if (messageLimit !== undefined && posted.length > messageLimit) return true;
  return posted.some((message) => {
    if (message.role === "user") return true;
    const { blocks, intact } = readMessageBlocks(message);
    return (
      !intact ||
      blocks.some((block) =>
        block.kind === "bot_message_sent"
          ? quietReply !== undefined &&
            block.toBotId === quietReply.requesterId &&
            block.intent === "result" &&
            !(message.clientNonce === quietReplyNonce(run.id) && block.text === quietReply.text)
          : !isToolActivityBlock(block),
      )
    );
  });
}

/**
 * Whether a teammate's request or question can be answered quietly: it does not reply to a
 * request or question of this bot, and the run did not turn to the user.
 */
async function answersQuietly(
  prisma: PrismaClient,
  run: DelegatedRun,
  text: string,
): Promise<boolean> {
  const source = await loadBotMessageContext(prisma, run.sourceMessageId);
  // Connected agents in another Space use a different delivery path and have no return link.
  if (!source?.returnToMessageId || !isQuietPeerRequest(source.intent, source.repliesToOwnRequest))
    return false;
  return !(await runTurnedToUser(prisma, run, {
    quietReply: { requesterId: source.fromBotId, text },
  }));
}

/**
 * Whether a teammate update's turn can end quiet: the run was woken by a status, FYI or result
 * that does not answer this bot's own request, and it did not turn to the user.
 */
export async function peerUpdateEndsQuietly(
  prisma: PrismaClient,
  run: DelegatedRun,
): Promise<boolean> {
  const source = await loadBotMessageContext(prisma, run.sourceMessageId);
  if (!source || !isQuietPeerUpdate(source.intent, source.repliesToRequest)) return false;
  return !(await runTurnedToUser(prisma, run));
}

/**
 * Return a delegated request's answer before its run ends, so the reply can then stay out of
 * the chat: the requester holds the text before the chat drops it. It uses the same delivery
 * key as the automatic return, which then finds the result already sent. `skipped` keeps the
 * reply visible as any other: the request is not one to answer quietly. `undelivered` keeps it
 * visible as the only copy, since the requester is gone, the answer is too long for one message
 * or the delivery failed.
 */
export async function returnDelegatedReplyQuietly(
  deps: Pick<ExecutorDeps, "prisma" | "events" | "jobs" | "runLease">,
  run: DelegatedRun,
  sender: { id: string; name: string },
  text: string,
): Promise<"sent" | "skipped" | "undelivered"> {
  const message = text.trim();
  if (!message) return "skipped";
  if (!(await answersQuietly(deps.prisma, run, message))) return "skipped";
  if (message.length > BOT_MESSAGE_MAX_LENGTH) return "undelivered";
  const requesterId = await requesterBotId(deps.prisma, run);
  if (!requesterId) return "undelivered";
  const sent = await messageBot(
    deps,
    run,
    sender,
    { bot_id: requesterId, message, intent: "result", deliveryKey: `auto-outcome:${run.id}` },
    { returnFrom: "running" },
  );
  return sent.ok ? "sent" : "undelivered";
}

/** Return a delegated run's terminal outcome unless it already sent one explicitly. */
export async function returnBotMessageOutcome(
  deps: Pick<ExecutorDeps, "prisma" | "events" | "jobs">,
  run: DelegatedRun,
  sender: { id: string; name: string },
  text: string,
  intent: "result" | "status" = "result",
  options?: {
    forceUnread?: boolean;
    /** The run failed even though it may already have sent a result. */
    failed?: boolean;
  },
) {
  const requesterId = await requesterBotId(deps.prisma, run);
  if (!requesterId) {
    await markBotOutcomeReturned(deps.prisma, run.id);
    // Handled: nothing to deliver. Return true so callers do not release a reservation.
    return true;
  }
  const sent = await deps.prisma.message.findMany({
    where: { threadId: run.threadId, runId: run.id },
    select: { id: true, blocks: true },
  });
  // Only an explicit result counts as a terminal outcome. Interim message_bot
  // status updates must not suppress the automatic final return.
  const alreadyReturned = sent.some((message) =>
    storedMessageBlocks(message).some(
      (block) =>
        block.kind === "bot_message_sent" &&
        block.toBotId === requesterId &&
        block.intent === "result",
    ),
  );
  if (alreadyReturned && options?.failed) {
    const notice = await messageBot(
      deps,
      run,
      sender,
      {
        bot_id: requesterId,
        message: clampBotMessage(botMessageFailureAfterResult(text)),
        intent: "status",
        deliveryKey: `auto-outcome-after-result:${run.id}`,
      },
      { returnFrom: "ended", forceUnread: options.forceUnread },
    );
    if (notice.ok) await markBotOutcomeReturned(deps.prisma, run.id);
    return notice.ok;
  }
  if (alreadyReturned) {
    await markBotOutcomeReturned(deps.prisma, run.id);
    return true;
  }
  const outcome = await messageBot(
    deps,
    run,
    sender,
    {
      bot_id: requesterId,
      message: clampBotMessage(text),
      intent,
      // One key per run so status vs result (executor vs reconciler) cannot double-deliver.
      deliveryKey: `auto-outcome:${run.id}`,
    },
    { returnFrom: "ended", forceUnread: options?.forceUnread },
  );
  if (outcome.ok) await markBotOutcomeReturned(deps.prisma, run.id);
  return outcome.ok;
}

/**
 * Tell the requester a delegated run is waiting on the user, so it can say so instead of
 * hearing nothing until the user answers. `waitId` is the paused attempt: one notice per wait.
 */
export async function reportBotMessageWait(
  deps: Pick<ExecutorDeps, "prisma" | "events" | "jobs" | "runLease">,
  run: DelegatedRun & { trigger: string },
  sender: { id: string; name: string },
  ask: string,
  waitId: string,
) {
  if (run.trigger !== "bot_message") return;
  // The delivery key makes a repeat a replay, so any failure is worth another try.
  await bestEffort(
    "bot message wait notice",
    retry(() => sendWaitNotice(deps, run, sender, ask, waitId), {
      attempts: 3,
      retryable: () => true,
    }),
  );
}

async function sendWaitNotice(
  deps: Pick<ExecutorDeps, "prisma" | "events" | "jobs" | "runLease">,
  run: DelegatedRun,
  sender: { id: string; name: string },
  ask: string,
  waitId: string,
) {
  const requesterId = await requesterBotId(deps.prisma, run);
  if (!requesterId) return;
  const sent = await messageBot(
    deps,
    run,
    sender,
    {
      bot_id: requesterId,
      message: clampBotMessage(botMessageWaitingText(ask)),
      intent: "status",
      deliveryKey: `waiting:${waitId}`,
    },
    { returnFrom: "waiting", forceUnread: true },
  );
  if (!sent.ok) getLogger().warn("bot message wait notice not sent", { error: sent.error });
}

async function markBotOutcomeReturned(prisma: PrismaClient, runId: string) {
  await prisma.run.updateMany({
    where: {
      id: runId,
      status: { in: ["completed", "failed", "cancelled"] },
      botOutcomeReturnedAt: null,
    },
    data: { botOutcomeReturnedAt: new Date() },
  });
}
