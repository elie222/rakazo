import { ORPCError } from "@orpc/server";
import type {
  JobPublisher,
  NotificationProvider,
  ProductAnalytics,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import {
  cancelThreadRuns,
  finishThreadStop,
  isStopMessage,
  notifyMemberMessage,
} from "@rakazo/adapters";
import type {
  Actor,
  MentionTargetInput,
  MessageBlock,
  PointSourceInput,
  ReplyPreview,
  ReplyQuoteInput,
} from "@rakazo/contracts";
import {
  FIRST_BOT_SPAWN_KEY,
  MessageBlock as MessageBlockSchema,
  messageTextFits,
} from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  ClientError,
  callIdFromClientNonce,
  isConversationalRun,
  isQuestionAskBlock,
  MODEL_REQUIRED_SEND_ERROR,
  meetingTranscriptMessage,
  memberMessageAlerts,
  messageBypassesTakeoverWait,
  pointSourceBlocks,
  pointSourceNote,
  QUEUE_HOLDING_RUN_STATUSES,
  runReadsThreadHistory,
  visibleTranscriptBlock,
} from "@rakazo/core";
import { messageReplyPreview } from "@rakazo/core/message-quote";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  answerWaitingRunWithTextInTransaction,
  appendEventInTransaction,
  createThreadMessageInTransaction,
  eligibleWaitingTextAnswer,
  findTextAnswerableAsks,
  IsolationError,
  loadMessageAuthor,
  lockRows,
  queueChatTurn,
  retireWaitingQuestionInTransaction,
  runHoldsChat,
  SpaceDeletionInProgressError,
  spaceTakesWork,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  touchGroupUpdatedAt,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  buildSendPrompt,
  buildUserMessageBlocks,
  resolveGroupSendAttachments,
  resolveSendAttachments,
} from "../content/artifacts.js";
import { sendHelperReply } from "./helper-reply.js";
import { assertPointChat, PointSourcesNeedPrivateChatError } from "./point-chat.js";
import { pickReplyQuotes, verifiedQuote } from "./reply-quotes.js";
import {
  cancelSupersededQueuedRuns,
  captureSend,
  enqueueRunsNeedingContinue,
  replayExistingSend,
  sendResult,
  sendRunClientNonce,
} from "./send-receipt.js";
import { loadActiveRunsForDispatch } from "./thread-active-runs.js";
import type { ExternalChatIntent } from "./thread-external-chat.js";
import {
  directChatAdmission,
  ExternalChatChangedError,
  sameExternalChat,
} from "./thread-external-chat.js";
import type { ImageAdmissionRun } from "./thread-image-admission.js";
import { assertThreadImageInput, sendAttachmentBlocks } from "./thread-image-admission.js";
import type { ThreadTarget } from "./thread-target.js";
import {
  assertBotChatRecipients,
  botChatRecipients,
  groupMentionPeople,
  groupSendTargets,
  lockAndLoadGroupMembers,
  resolveOwnedConnectorDisplayNames,
  splitMentionTargets,
} from "./thread-target.js";

const STEERABLE_RUN_STATUSES = new Set<string>(QUEUE_HOLDING_RUN_STATUSES);
/**
 * An answer steers the waiting run it resumes when the model must see its image, or when the run
 * reads no thread history and would otherwise never get the attachment.
 */
function answerSteersRun(
  run: { trigger?: string | null },
  attachments: MessageBlock[],
  imageHandling: "confirm" | "file" | undefined,
) {
  return (
    (imageHandling === "confirm" && attachments.some((block) => block.kind === "image")) ||
    (attachments.length > 0 && !runReadsThreadHistory(run.trigger))
  );
}

/** Background work holds pending steering; paused cards never hold the queue. */
function steersUserMessage(run: { status: string; trigger?: string | null }) {
  return STEERABLE_RUN_STATUSES.has(run.status) && isConversationalRun(run.trigger);
}

/** A run acts with its sender's accounts, so only that person's messages may steer it. */
function steersMessageFrom(
  run: { status: string; trigger?: string | null; userId: string },
  actor: Actor,
) {
  return steersUserMessage(run) && run.userId === actor.userId;
}

export function latestWaitingRun<T extends { id: string; status: string; updatedAt: Date }>(
  runs: T[],
) {
  const later = (a: T, b: T) =>
    a.updatedAt.getTime() - b.updatedAt.getTime() || a.id.localeCompare(b.id);
  return runs
    .filter((run) => run.status === "waiting_input")
    .reduce<T | undefined>(
      (latest, run) => (!latest || later(run, latest) > 0 ? run : latest),
      undefined,
    );
}

/**
 * The runs among `runs` whose waiting card a typed message can answer. A card that waits for a
 * click, such as an approval or a request for a secret, is left out: it keeps waiting while the
 * message answers a question or reaches every member. One batched read covers every waiting run,
 * so the group and thread locks are not held for one message query per run.
 */
async function runsWaitingOnText<T extends { id: string; status: string; updatedAt: Date }>(
  tx: Prisma.TransactionClient,
  threadId: string,
  runs: T[],
): Promise<T[]> {
  const waiting = runs.filter((run) => run.status === "waiting_input");
  const answerable = await findTextAnswerableAsks(tx, {
    threadId,
    runIds: waiting.map((run) => run.id),
  });
  return waiting.filter((run) => answerable.has(run.id));
}

/**
 * Admit a confirmed image against the model each recipient run will use: the waiting runs this
 * text answers, otherwise the run that would take it as steering, otherwise the bot's default.
 */
async function assertImageRecipients(
  tx: Prisma.TransactionClient,
  actor: Actor,
  target: { threadId: string },
  text: string | undefined,
  attachmentBlocks: MessageBlock[],
  recipient: {
    botId: string;
    runs: Array<ImageAdmissionRun & { id: string; userId: string }>;
    imageAdmission: Parameters<typeof assertThreadImageInput>[5];
    /** The quote the send resolved, so image admission picks the run the text itself answers. */
    replyToMessageId?: string;
  },
) {
  if (!attachmentBlocks.some((block) => block.kind === "image")) return;
  const { botId, runs } = recipient;
  const answered = [];
  for (const run of runs.filter(
    (run) => run.status === "waiting_input" && run.userId === actor.userId,
  )) {
    const eligible = await eligibleWaitingTextAnswer(tx, {
      spaceId: actor.spaceId,
      threadId: target.threadId,
      runId: run.id,
      answeredByUserId: actor.userId,
      answer: text ?? "",
      ...(recipient.replyToMessageId ? { replyToMessageId: recipient.replyToMessageId } : {}),
    });
    if (eligible) answered.push(run);
  }
  // Another person's run never takes this message: it starts or steers the sender's own run,
  // so only their runs can decide which model the image must suit.
  const own = runs.filter((run) => run.userId === actor.userId);
  const current =
    own.find(steersUserMessage) ?? own.find((run) => STEERABLE_RUN_STATUSES.has(run.status));
  for (const run of answered.length ? answered : [current]) {
    await assertThreadImageInput(
      tx as unknown as PrismaClient,
      actor,
      botId,
      attachmentBlocks,
      run && (isConversationalRun(run.trigger) || run.status === "waiting_input") ? run : undefined,
      recipient.imageAdmission,
    );
  }
}

export async function sendThreadMessage(
  deps: {
    prisma: PrismaClient;
    events: ThreadEvents;
    jobs: JobPublisher;
    imageAdmission?: Parameters<typeof assertThreadImageInput>[5];
    maxAttachmentsPerMessage?: number;
    analytics?: ProductAnalytics;
    sender?: { author: Awaited<ReturnType<typeof loadMessageAuthor>> };
    sandbox: SandboxProvider;
    notifications?: NotificationProvider;
  },
  actor: Actor,
  target: ThreadTarget,
  input: {
    text?: string;
    meetingTranscript?: string;
    artifactIds?: string[];
    imageHandling?: "confirm" | "file";
    mentions?: MentionTargetInput[];
    helperReply?: true;
    replyToMessageId?: string;
    replyQuote?: string;
    replyQuotes?: ReplyQuoteInput[];
    fromPage?: true;
    pointSources?: PointSourceInput[];
    clientNonce?: string;
    expectedExternalChat?: ExternalChatIntent;
    nativeCalendarDeviceKey?: string;
    nativeCalendarSessionId?: string;
    nativeCalendarDeviceDigest?: string;
    /** No model to start a turn: the send may only stop active work. */
    noModel?: boolean;
  },
  releaseTakeover?: (runId: string) => Promise<void>,
  /** Runs saved with the message, after the thread lock and before the message is routed. */
  startRoutines?: (tx: Prisma.TransactionClient) => Promise<Array<{ id: string; status: string }>>,
) {
  if (target.kind !== "bot" && input.expectedExternalChat) throw new ExternalChatChangedError();
  const directRoute = directChatAdmission(actor, input, Boolean(startRoutines));
  if (input.meetingTranscript) {
    const text = meetingTranscriptMessage(input.meetingTranscript);
    if (!messageTextFits(text))
      throw new ClientError("BAD_REQUEST", "The transcript is too long for one message.");
    input = { ...input, text };
  }
  // A transcript is reference material, including when a retry replays an earlier send.
  const replay = () =>
    replayExistingSend(deps, target.threadId, input.clientNonce, {
      releaseTakeover,
      preserveTakeover: Boolean(input.meetingTranscript || input.helperReply),
      verifyRoute:
        target.kind === "bot"
          ? (runs) =>
              deps.prisma.$transaction(async (tx) => {
                const route = await directRoute(tx, target);
                if (
                  (route && runs.length !== 1) ||
                  runs.some((run) => !sameExternalChat(run, route))
                )
                  throw new ExternalChatChangedError();
              }, THREAD_LOCK_TRANSACTION_OPTIONS)
          : undefined,
    });
  const existing = await replay();
  if (existing) return existing;
  // Live events carry the call id so a spoken turn joins the call card on first
  // paint; without it the bubble shows loose until a refetch reads the nonce.
  const callId = callIdFromClientNonce(input.clientNonce);
  const requestedReplyQuote = input.replyQuote?.trim() || undefined;
  if (requestedReplyQuote && !input.replyToMessageId) {
    throw new ORPCError("BAD_REQUEST", { message: "replyQuote requires replyToMessageId." });
  }

  const sourceBlocks = input.pointSources?.length ? pointSourceBlocks(input.pointSources) : [];
  if (sourceBlocks.length && target.kind !== "bot") throw new PointSourcesNeedPrivateChatError();

  // The person's words as saved: with picked quotes, their comments lead the text.
  let text = input.text;
  const commit = () =>
    deps.prisma.$transaction(async (tx) => {
      // A Space being deleted takes no new turns; its lock comes before the group and thread rows.
      if (!(await spaceTakesWork(tx, actor.spaceId))) throw new SpaceDeletionInProgressError();
      const admittedExternalChat =
        target.kind === "bot" && input.expectedExternalChat && !input.helperReply
          ? await directRoute(tx, target)
          : undefined;
      const author = deps.sender ? deps.sender.author : await loadMessageAuthor(tx, actor.userId);
      let routineRuns: Array<{ id: string; status: string }> = [];
      const picked = input.replyQuotes
        ? await pickReplyQuotes(
            tx,
            target.threadId,
            input.replyQuotes,
            input.text,
            Boolean(input.artifactIds?.length || sourceBlocks.length),
          )
        : undefined;
      const replyToMessageIdInput = picked
        ? (picked.quotes[0]?.messageId ?? input.replyQuotes?.[0]?.messageId)
        : input.replyToMessageId;
      text = picked ? picked.text : input.text;
      const replyQuotes = picked?.quotes.length ? picked.quotes : undefined;
      let replyToMessageId: string | undefined;
      let replyQuote: string | undefined;
      let replyPreview: ReplyPreview | null | undefined;
      let repliedBotId: string | undefined;
      let repliedQuestionRunId: string | undefined;
      if (replyToMessageIdInput) {
        const reply = await tx.message.findFirst({
          where: { id: replyToMessageIdInput, threadId: target.threadId, externalChat: false },
          select: {
            id: true,
            blocks: true,
            role: true,
            botId: true,
            authorUserId: true,
            runId: true,
          },
        });
        // A missing target must not lose the send or retain an unverified id.
        // The empty server-owned quote preserves the unavailable state after reload.
        if (!reply) {
          replyQuote = "";
          replyPreview = null;
        } else {
          replyToMessageId = replyToMessageIdInput;
          if (reply.role === "bot" && reply.botId) repliedBotId = reply.botId;
          const parsed = MessageBlockSchema.array().safeParse(reply.blocks);
          replyPreview = null;
          if (parsed.success) {
            if (
              reply.role === "bot" &&
              parsed.data.some(
                (block) =>
                  block.kind === "ask" && isQuestionAskBlock(block) && block.status !== "answered",
              )
            ) {
              repliedQuestionRunId = reply.runId ?? undefined;
            }
            replyPreview = messageReplyPreview(
              parsed.data,
              reply.role as ReplyPreview["role"],
              reply.botId ?? undefined,
              await loadMessageAuthor(tx, reply.authorUserId),
            );
            // Attachment labels stay in the preview; only selected text is persisted as a quote.
            if (
              !requestedReplyQuote &&
              !picked &&
              !replyPreview.attachment &&
              !(input.fromPage && replyPreview.page)
            ) {
              replyQuote = replyPreview.text || undefined;
            }
          }
          // Persist only text derived from the authoritative parent. A
          // mismatch or a derivation failure still sends a plain reply so
          // quote verification cannot lose a message.
          if (picked) replyQuote = picked.quotes[0]?.quote;
          else if (requestedReplyQuote && parsed.success) {
            replyQuote = verifiedQuote(parsed.data, reply.role, requestedReplyQuote);
          }
        }
      }

      if (input.helperReply) {
        return sendHelperReply(tx, actor, target, input, {
          author,
          replyToMessageId,
          repliedBotId,
          replyQuote,
          replyPreview,
          withRoutines: Boolean(startRoutines),
        });
      }

      const composerAnswerInput = (message: { id: string; seq: number }) => ({
        spaceId: actor.spaceId,
        threadId: target.threadId,
        answeredByUserId: actor.userId,
        answer: text ?? "",
        beforeMessageSeq: message.seq,
        ...(replyToMessageId ? { replyToMessageId } : {}),
        answerMessageId: message.id,
      });
      const targetedQuestionRun = (
        runs: readonly { id: string; status: string; userId: string }[],
      ) =>
        runs.find(
          (run) =>
            run.id === repliedQuestionRunId &&
            run.status === "waiting_input" &&
            run.userId === actor.userId,
        )?.id;

      if (target.kind === "bot") {
        const mentionTargets = splitMentionTargets(input.mentions);
        const { alertUserIds, wakeBot } = botChatRecipients(target.botId, mentionTargets);
        if (alertUserIds) await assertBotChatRecipients(tx, actor, target, alertUserIds);
        const { blocks: attachmentBlocks, artifacts } = await resolveSendAttachments(
          { prisma: tx, maxAttachmentsPerMessage: deps.maxAttachmentsPerMessage },
          actor,
          target.botId,
          input.artifactIds,
          target.bot.thread?.memberUserId ?? null,
        );
        const connectorNames = await resolveOwnedConnectorDisplayNames(
          tx,
          actor,
          mentionTargets.connectorMentionIds,
        );
        // Match message counter locking before inspecting runs, without changing counters on rejection.
        const externalChat = admittedExternalChat ?? (await directRoute(tx, target));
        if (sourceBlocks.length) {
          await assertPointChat(tx, actor, target.botId, target.threadId);
          for (const { imageArtifactId } of sourceBlocks) {
            if (
              imageArtifactId &&
              !attachmentBlocks.some(
                (block) => block.kind === "image" && block.artifactId === imageArtifactId,
              )
            )
              throw new ClientError("BAD_REQUEST", "The picked image is missing.");
          }
        }
        routineRuns = (await startRoutines?.(tx)) ?? [];
        const activeRuns = await loadActiveRunsForDispatch(tx, target.threadId, target.botId);
        const stopping =
          activeRuns.length > 0 &&
          !routineRuns.length &&
          !input.replyQuotes &&
          isStopMessage(input);
        if (externalChat && activeRuns.length && !stopping)
          throw new ClientError(
            "CONFLICT",
            "Wait for the assistant's reply or stop it before sending.",
          );
        if (wakeBot && input.imageHandling === "confirm") {
          await assertImageRecipients(tx, actor, target, text, attachmentBlocks, {
            botId: target.botId,
            runs: activeRuns,
            imageAdmission: deps.imageAdmission,
            replyToMessageId,
          });
        }
        const blocks = [
          ...sourceBlocks,
          ...buildUserMessageBlocks(
            text,
            sendAttachmentBlocks(attachmentBlocks, artifacts, input.imageHandling),
          ),
        ];
        const reserveSourceRun = wakeBot && activeRuns.length === 0;
        const message = await createThreadMessageInTransaction(
          tx,
          {
            threadId: target.threadId,
            externalChat: Boolean(externalChat),
            role: "user",
            authorUserId: actor.userId,
            blocks,
            replyToMessageId,
            replyQuote,
            replyQuotes,
            clientNonce: input.clientNonce,
            nativeCalendarSessionId: input.nativeCalendarSessionId,
            nativeCalendarDeviceDigest: input.nativeCalendarDeviceDigest,
          },
          { reserveSourceRun },
        );
        const messagePayload = {
          messageId: message.id,
          seq: message.seq,
          role: "user",
          blocks: blocks.map(visibleTranscriptBlock),
          ...(message.externalChat ? { externalChat: true } : {}),
          author,
          callId,
          alertUserIds,
          replyToMessageId,
          replyQuote,
          replyQuotes,
          replyPreview,
        };
        if (!wakeBot) {
          const event = await appendEventInTransaction(tx, {
            spaceId: actor.spaceId,
            threadId: target.threadId,
            botId: target.botId,
            type: "thread.message.created",
            payload: { ...messagePayload, runIds: [] },
          });
          return { message, alertUserIds, runs: [], routineRuns, eventSeq: event.seq };
        }
        if (input.noModel && !stopping) {
          throw new ORPCError("BAD_REQUEST", { message: MODEL_REQUIRED_SEND_ERROR });
        }
        if (externalChat && stopping) {
          const [run] = activeRuns;
          if (!run) throw new IsolationError();
          const event = await appendEventInTransaction(tx, {
            spaceId: actor.spaceId,
            threadId: target.threadId,
            botId: target.botId,
            type: "thread.message.created",
            runId: run.id,
            payload: { ...messagePayload, runIds: [run.id] },
          });
          const stop = await cancelThreadRuns(actor, target, { botId: target.botId })(tx);
          return { message, runs: [run], routineRuns, eventSeq: event.seq, stop };
        }
        const answered: typeof activeRuns = [];
        const targetedRunId = targetedQuestionRun(activeRuns);
        // Someone else's question stays on its card; this message starts the sender's own run.
        for (const run of activeRuns.filter(
          (run) =>
            !input.meetingTranscript &&
            !stopping &&
            run.status === "waiting_input" &&
            run.userId === actor.userId,
        )) {
          if (targetedRunId && run.id !== targetedRunId) continue;
          if (
            await answerWaitingRunWithTextInTransaction(tx, {
              ...composerAnswerInput(message),
              runId: run.id,
            })
          )
            answered.push({ ...run, status: "queued" });
          else
            await retireWaitingQuestionInTransaction(tx, {
              ...composerAnswerInput(message),
              botId: target.botId,
              runId: run.id,
            });
        }
        if (answered.length) {
          const primary = answered[0];
          if (!primary) throw new IsolationError();
          await tx.message.update({ where: { id: message.id }, data: { runId: primary.id } });
          const steered = answered.filter((run) =>
            answerSteersRun(run, [...sourceBlocks, ...attachmentBlocks], input.imageHandling),
          );
          for (const run of steered) {
            await tx.steeringMessage.create({
              data: {
                messageId: message.id,
                botId: target.botId,
                userId: actor.userId,
                runId: run.id,
              },
            });
          }
          const event = await appendEventInTransaction(tx, {
            spaceId: actor.spaceId,
            threadId: target.threadId,
            botId: target.botId,
            type: "thread.message.created",
            runId: primary.id,
            payload: { ...messagePayload, runIds: answered.map((run) => run.id) },
          });
          return {
            message,
            alertUserIds,
            runs: answered,
            routineRuns,
            eventSeq: event.seq,
            answeredIntro:
              target.bot.spawnKey === FIRST_BOT_SPAWN_KEY &&
              answered.some((run) => run.trigger === "created"),
          };
        }
        const holdingRuns = stopping
          ? activeRuns
          : activeRuns.filter(
              (run) =>
                QUEUE_HOLDING_RUN_STATUSES.some((status) => status === run.status) &&
                !messageBypassesTakeoverWait(run, !input.meetingTranscript) &&
                runHoldsChat(run),
            );
        const active =
          holdingRuns.find((run) => steersMessageFrom(run, actor)) ??
          holdingRuns.find(steersUserMessage) ??
          holdingRuns[0];
        if (active) {
          // Another person's message waits for a run of its own, which acts with their accounts,
          // and is never shown as part of theirs.
          const ownRunId = active.userId === actor.userId ? active.id : null;
          await tx.steeringMessage.create({
            data: {
              messageId: message.id,
              botId: target.botId,
              userId: actor.userId,
              runId: steersMessageFrom(active, actor) ? active.id : null,
            },
          });
          if (ownRunId) {
            await tx.message.update({ where: { id: message.id }, data: { runId: ownRunId } });
          }
          const event = await appendEventInTransaction(tx, {
            spaceId: actor.spaceId,
            threadId: target.threadId,
            botId: target.botId,
            type: "thread.message.created",
            runId: ownRunId ?? undefined,
            payload: messagePayload,
          });
          if (stopping) {
            const stop = await cancelThreadRuns(actor, target, { botId: target.botId })(tx);
            return {
              message,
              alertUserIds,
              runs: [active],
              routineRuns,
              eventSeq: event.seq,
              stop,
            };
          }
          return { message, alertUserIds, runs: [active], routineRuns, eventSeq: event.seq };
        }
        const prompt = buildSendPrompt(
          [...sourceBlocks.map(pointSourceNote), picked ? picked.ownText : input.text]
            .filter(Boolean)
            .join("\n\n"),
          artifacts,
          connectorNames,
        );
        const { run, eventSeq } = await queueChatTurn(deps.prisma, tx, {
          spaceId: actor.spaceId,
          botId: target.botId,
          threadId: target.threadId,
          userId: actor.userId,
          reservedRunId: reserveSourceRun ? message.runId : null,
          messageId: message.id,
          prompt,
          clientNonce: sendRunClientNonce(input.clientNonce, message.id),
          payload: messagePayload,
          externalChat,
        });
        // The active set was read under the thread lock. An idle chat has nothing to supersede.
        if (activeRuns.length)
          await cancelSupersededQueuedRuns(tx, {
            threadId: target.threadId,
            botIds: [target.botId],
            keepRunIds: [run.id],
          });
        return { message, alertUserIds, runs: [run], routineRuns, eventSeq };
      }

      const members = await lockAndLoadGroupMembers(tx, actor, target);
      const memberBotIds = members.map((member) => member.botId);
      const mentionTargets = splitMentionTargets(input.mentions);
      const people = await groupMentionPeople(tx, actor, input);
      const recipients = groupSendTargets(members, input, repliedBotId, people);
      let { botIds: targetBotIds, namesNobody } = recipients;
      const { blocks: attachmentBlocks, artifacts } = await resolveGroupSendAttachments(
        { prisma: tx, maxAttachmentsPerMessage: deps.maxAttachmentsPerMessage },
        actor,
        target.groupId,
        memberBotIds,
        input.artifactIds,
      );
      const connectorNames = await resolveOwnedConnectorDisplayNames(
        tx,
        actor,
        mentionTargets.connectorMentionIds,
      );
      // Group ownership is locked first, then the thread, as in the normal write path.
      await lockRows(tx, { threads: target.threadId });
      routineRuns = (await startRoutines?.(tx)) ?? [];
      let activeRuns = await tx.run.findMany({
        where: {
          threadId: target.threadId,
          botId: { in: targetBotIds },
          status: { in: [...ACTIVE_RUN_STATUSES] },
        },
        select: {
          id: true,
          taskId: true,
          botId: true,
          status: true,
          trigger: true,
          userId: true,
          modelProvider: true,
          modelId: true,
          modelPinned: true,
          routine: { select: { inChat: true } },
          thinkingLevel: true,
          updatedAt: true,
        },
      });
      // A plain message while members wait on the sender answers the sender's latest question
      // only; questions waiting on someone else stay on their cards, and so does a card that
      // waits for a click, which typed text cannot answer.
      const asking = namesNobody
        ? latestWaitingRun(
            await runsWaitingOnText(
              tx,
              target.threadId,
              activeRuns.filter((run) => run.userId === actor.userId),
            ),
          )
        : undefined;
      if (asking) {
        targetBotIds = [asking.botId];
        namesNobody = false;
        activeRuns = activeRuns.filter((run) => run.botId === asking.botId);
      }
      if (input.imageHandling === "confirm") {
        for (const botId of targetBotIds) {
          await assertImageRecipients(tx, actor, target, text, attachmentBlocks, {
            botId,
            runs: activeRuns.filter((run) => run.botId === botId),
            imageAdmission: deps.imageAdmission,
            replyToMessageId,
          });
        }
      }
      const blocks = buildUserMessageBlocks(
        text,
        sendAttachmentBlocks(attachmentBlocks, artifacts, input.imageHandling),
      );
      const message = await createThreadMessageInTransaction(tx, {
        threadId: target.threadId,
        role: "user",
        authorUserId: actor.userId,
        blocks,
        replyToMessageId,
        replyQuote,
        replyQuotes,
        clientNonce: input.clientNonce,
      });
      // A bare "stop" while any member, or a helper it started, works is the Stop button,
      // as in a bot's own chat.
      const working =
        !routineRuns.length && !input.replyQuotes && isStopMessage(input)
          ? await tx.run.findFirst({
              where: {
                OR: [
                  { threadId: target.threadId, botId: { in: memberBotIds } },
                  {
                    trigger: BACKGROUND_HELPER_TRIGGER,
                    sourceMessage: { threadId: target.threadId },
                  },
                ],
                status: { in: [...ACTIVE_RUN_STATUSES] },
              },
              select: { id: true, taskId: true, botId: true, status: true, userId: true },
            })
          : null;
      if (working) {
        await touchGroupUpdatedAt(tx, target.groupId);
        const event = await appendEventInTransaction(tx, {
          spaceId: actor.spaceId,
          threadId: target.threadId,
          botId: working.botId,
          type: "thread.message.created",
          payload: {
            messageId: message.id,
            seq: message.seq,
            role: "user",
            blocks,
            author,
            callId,
            // The stopped run is the receipt a retry of this send replays.
            runIds: [working.id],
            replyToMessageId,
            replyQuote,
            replyQuotes,
            replyPreview,
          },
        });
        // Steering is cleared for the members locked above, not the earlier snapshot.
        const stop = await cancelThreadRuns(
          actor,
          { ...target, memberBotIds },
          { botId: working.botId },
        )(tx);
        return { message, runs: [working], routineRuns, eventSeq: event.seq, stop };
      }
      if (input.noModel) {
        throw new ORPCError("BAD_REQUEST", { message: MODEL_REQUIRED_SEND_ERROR });
      }
      const activeByBotId = new Map<string, (typeof activeRuns)[number]>();
      const rank = (candidate: (typeof activeRuns)[number]) =>
        steersMessageFrom(candidate, actor) ? 2 : steersUserMessage(candidate) ? 1 : 0;
      const answeredByBotId = new Map<string, Array<(typeof activeRuns)[number]>>();
      const targetedRunId = targetedQuestionRun(activeRuns);
      for (const run of activeRuns) {
        if (run.status === "waiting_input") {
          // Someone else's question stays on its card; this message starts the sender's own run.
          if (run.userId !== actor.userId || (targetedRunId && run.id !== targetedRunId)) continue;
          const answered = await answerWaitingRunWithTextInTransaction(tx, {
            ...composerAnswerInput(message),
            runId: run.id,
          });
          if (answered) {
            const queuedForBot = answeredByBotId.get(run.botId) ?? [];
            queuedForBot.push({ ...run, status: "queued" });
            answeredByBotId.set(run.botId, queuedForBot);
          } else {
            await retireWaitingQuestionInTransaction(tx, {
              ...composerAnswerInput(message),
              botId: run.botId,
              runId: run.id,
            });
          }
          continue;
        }
        if (
          !STEERABLE_RUN_STATUSES.has(run.status) ||
          messageBypassesTakeoverWait(run) ||
          !runHoldsChat(run)
        )
          continue;
        const current = activeByBotId.get(run.botId);
        if (!current || rank(run) > rank(current)) activeByBotId.set(run.botId, run);
      }
      const runs: Array<{
        newlyQueued?: true;
        id: string;
        taskId: string;
        botId: string;
        status: string;
        userId: string;
        trigger?: string | null;
      }> = [];
      for (const botId of targetBotIds) {
        const answered = answeredByBotId.get(botId);
        if (answered) {
          const steered = answered.filter((run) =>
            answerSteersRun(run, attachmentBlocks, input.imageHandling),
          );
          for (const run of steered) {
            await tx.steeringMessage.create({
              data: { messageId: message.id, botId, userId: actor.userId, runId: run.id },
            });
          }
          // A person who answered the member's question is talking to it.
          await tx.run.updateMany({
            where: { id: { in: answered.map((run) => run.id) } },
            data: { groupReplyOptional: false },
          });
          runs.push(...answered);
          continue;
        }
        const active = activeByBotId.get(botId);
        if (active) {
          // Naming a member that is still working on an unnamed message makes its reply required.
          if (!namesNobody && steersUserMessage(active)) {
            await tx.run.update({ where: { id: active.id }, data: { groupReplyOptional: false } });
          }
          await tx.steeringMessage.create({
            data: {
              messageId: message.id,
              botId,
              userId: actor.userId,
              runId: steersMessageFrom(active, actor) ? active.id : null,
            },
          });
          runs.push(active);
          continue;
        }
        const run = await tx.run.create({
          data: {
            spaceId: actor.spaceId,
            botId,
            threadId: target.threadId,
            prompt: buildSendPrompt(
              picked ? picked.ownText : input.text,
              artifacts,
              connectorNames,
            ),
            userId: actor.userId,
            status: "queued",
            trigger: "user",
            groupReplyOptional: namesNobody,
            clientNonce: sendRunClientNonce(input.clientNonce, message.id, botId),
            sourceMessageId: message.id,
          },
        });
        runs.push({ ...run, newlyQueued: true });
      }
      const firstRun = runs[0];
      // The message belongs to a run of the sender's, never to one another member started.
      const ownRun = runs.find((run) => run.userId === actor.userId);
      // The event names the bot of the run it carries, so clients pair them correctly.
      const eventBotId = ownRun?.botId ?? firstRun?.botId ?? targetBotIds[0] ?? memberBotIds[0];
      if (!eventBotId) throw new IsolationError("Group send did not resolve a target");
      if (firstRun) {
        if (ownRun) {
          await tx.message.update({ where: { id: message.id }, data: { runId: ownRun.id } });
        }
        const createdRuns = runs.filter(
          (run) => !activeByBotId.has(run.botId) && !answeredByBotId.has(run.botId),
        );
        if (createdRuns.length) {
          await cancelSupersededQueuedRuns(tx, {
            threadId: target.threadId,
            botIds: createdRuns.map((run) => run.botId),
            keepRunIds: createdRuns.map((run) => run.id),
          });
        }
      }
      await touchGroupUpdatedAt(tx, target.groupId);
      const event = await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: target.threadId,
        botId: eventBotId,
        type: "thread.message.created",
        runId: firstRun ? ownRun?.id : activeRuns[0]?.id,
        payload: {
          messageId: message.id,
          seq: message.seq,
          role: "user",
          blocks,
          author,
          callId,
          alertUserIds: recipients.alertUserIds,
          runIds: runs.map((run) => run.id),
          replyToMessageId,
          replyQuote,
          replyQuotes,
          replyPreview,
        },
      });
      return {
        message,
        runs,
        routineRuns,
        eventSeq: event.seq,
        alertUserIds: recipients.alertUserIds,
      };
    }, THREAD_LOCK_TRANSACTION_OPTIONS);

  const committed = await withTransactionRetry(commit).catch(async (error) => {
    const winner = await replay();
    if (winner) return { replay: winner } as const;
    throw error;
  });
  if ("replay" in committed) return committed.replay;
  captureSend(
    deps.analytics,
    actor.userId,
    committed.message,
    "answeredIntro" in committed && committed.answeredIntro === true,
  );
  if ("stop" in committed && committed.stop) {
    await finishThreadStop(deps, actor, target, committed.stop);
    return sendResult(committed.message, committed.runs);
  }
  // A fresh run cannot have requested a takeover. Only a reply steering existing work
  // can hand a screen back. Wake the worker independently of realtime delivery.
  const wake = async () => {
    if (releaseTakeover && !input.meetingTranscript && !input.helperReply) {
      for (const run of committed.runs) {
        if (!("newlyQueued" in run) && steersMessageFrom(run, actor)) await releaseTakeover(run.id);
      }
    }
    await enqueueRunsNeedingContinue(deps.jobs, [...committed.routineRuns, ...committed.runs]);
  };
  await Promise.all([deps.events.notify(target.threadId, committed.eventSeq), wake()]);
  if (committed.runs.length > 0 || committed.routineRuns.length > 0)
    await deps.events.publishSpaceChange?.(actor.spaceId, "runs");
  if (
    memberMessageAlerts({
      callId,
      blocks: committed.message.blocks,
      replyToMessageId: committed.message.replyToMessageId,
    })
  ) {
    // Not awaited: the sender's reply does not wait on anyone else's devices.
    void notifyMemberMessage(deps, {
      spaceId: actor.spaceId,
      threadId: target.threadId,
      authorUserId: actor.userId,
      messageId: committed.message.id,
      alertUserIds: "alertUserIds" in committed ? committed.alertUserIds : undefined,
      text: (input.meetingTranscript ?? text)?.trim() ?? "",
    }).catch((error) => getLogger().error("member message notification", error));
  }
  return sendResult(committed.message, committed.runs);
}
