import type { ApprovalMode, MessageBlock } from "@rakazo/contracts";
import type { ActionApprovalRule } from "@rakazo/core";
import {
  BACKGROUND_HELPER_TRIGGER,
  containsMeetingTranscript,
  HELPER_RESULT_TRIGGER,
  inboundRoutinePrompts,
  isQuestionAskBlock,
  resolveAskChoice,
} from "@rakazo/core";
import {
  findAutoReviewPreference,
  listApprovalRules,
  readMessageBlocks,
  storedMessageBlocks,
  storedReplyQuotes,
} from "@rakazo/db";
import {
  REVIEW_OWNER_MESSAGES,
  REVIEW_OWNER_MESSAGES_WINDOW_MS,
} from "../../approvals/review-owner-messages.js";
import {
  isUnverifiedSenderClientNonce,
  UNVERIFIED_SENDER_NONCE_PREFIX,
} from "../../messaging/intake/message-nonce.js";
import type { EffectiveModelRole } from "../../models/model-roles.js";
import { effectiveApprovalModel } from "../../models/model-roles.js";
import { routineTaskInstructions } from "../../routines/routine-watch.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { loadRunOrigin } from "../lifecycle/run-origin.js";
import { modelCreditBillingEnabled } from "../turn/run-model.js";

/** A run can cache restrictions, but a new organization policy can revoke a grant mid-run. */
export function createRunTrustLoaders(
  deps: ExecutorDeps,
  input: {
    run: {
      userId: string;
      spaceId: string;
      trigger: string;
      delegatedFromRunId?: string | null;
      threadId?: string;
      sourceMessageId?: string | null;
    };
    runId: string;
    botId: string;
    taskPrompt: string;
    ownerStartedRun: boolean;
    directOwnerChatRun?: boolean;
    messagingChannelRun: boolean;
    sourceMessage: { id: string; role: string; blocks: unknown; replyQuotes?: unknown } | null;
    /** The owner's own chat-app message that started a messaging run; absent for anyone else. */
    ownerChatMessageBlocks?: MessageBlock[];
  },
) {
  const {
    run,
    runId,
    botId,
    taskPrompt,
    ownerStartedRun,
    directOwnerChatRun = ownerStartedRun && run.trigger !== "routine",
    messagingChannelRun,
    sourceMessage,
    ownerChatMessageBlocks,
  } = input;
  let approvalRulesPromise: Promise<ActionApprovalRule[]> | undefined;
  const loadApprovalRules = () => {
    approvalRulesPromise ??= listApprovalRules(deps.prisma, {
      userId: run.userId,
      spaceId: run.spaceId,
    }).then((rules) => {
      if (rules.some((rule) => rule.effect === "always_allow")) approvalRulesPromise = undefined;
      return rules as ActionApprovalRule[];
    });
    return approvalRulesPromise;
  };
  // After the run itself changes a rule, later calls in this attempt read the rules again.
  const forgetApprovalRules = () => {
    approvalRulesPromise = undefined;
  };
  let approvalModelPromise: Promise<EffectiveModelRole> | undefined;
  const loadApprovalModel = () =>
    (approvalModelPromise ??= modelCreditBillingEnabled(deps).then((includedApproval) =>
      effectiveApprovalModel(
        deps,
        { userId: run.userId, spaceId: run.spaceId },
        {
          includedApproval,
        },
      ),
    ));
  let autoReviewPreferencePromise:
    | Promise<{ enabled: boolean; skipApprovals: boolean; awayMode?: ApprovalMode | null }>
    | undefined;
  const loadAutoReviewPreference = () => {
    autoReviewPreferencePromise ??= findAutoReviewPreference(deps.prisma, {
      userId: run.userId,
      spaceId: run.spaceId,
    }).then((row) => {
      if (row?.skipApprovals || row?.awayMode === "never") autoReviewPreferencePromise = undefined;
      return row ?? { enabled: true, skipApprovals: false, awayMode: null };
    });
    return autoReviewPreferencePromise;
  };
  // The task leaves out what the owner wrote under each passage they quoted (see pickReplyQuotes).
  // The passages themselves may be anyone's words, so only the comments count.
  const quoteComments =
    ownerStartedRun && !messagingChannelRun && sourceMessage?.role === "user"
      ? ownerText(
          storedReplyQuotes(sourceMessage).flatMap(({ comment }) =>
            comment ? [{ kind: "text" as const, text: comment }] : [],
          ),
        )
      : "";
  const startingOwnerWords = async () => {
    // The executor passes chat-app blocks only for the owner's own message.
    const ownerBlocks =
      ownerStartedRun && !messagingChannelRun && sourceMessage?.role === "user"
        ? storedMessageBlocks(sourceMessage)
        : run.trigger === "messaging"
          ? ownerChatMessageBlocks
          : undefined;
    if (ownerBlocks) {
      return ownerText(ownerBlocks);
    }
    // Saved when the routine fired, so a later edit cannot change what this run judges.
    if (run.trigger === "routine") return routineTaskInstructions(taskPrompt);
    if (run.trigger === "webhook") {
      const routines = await deps.prisma.routine.findMany({
        where: { botId: botId, spaceId: run.spaceId, userId: run.userId },
        select: { name: true, prompt: true },
      });
      return inboundRoutinePrompts(taskPrompt, routines).join("\n\n");
    }
    return "";
  };
  // What the owner typed into this run's own question cards, which only the run's user can
  // answer. A picked option is the bot's wording, so only typed answers count.
  const ownerTypedAnswers = async () => {
    if (!run.threadId) return [];
    const messages = await deps.prisma.message.findMany({
      where: { threadId: run.threadId, runId, role: "bot" },
      orderBy: { seq: "asc" },
      select: { id: true, blocks: true },
    });
    return messages.flatMap((message) =>
      storedMessageBlocks(message).flatMap((block) => {
        if (
          block.kind !== "ask" ||
          !isQuestionAskBlock(block) ||
          block.status !== "answered" ||
          block.dismissed ||
          block.expired
        )
          return [];
        if (block.answers) return block.answers.flatMap((answer) => answer.otherAnswer ?? []);
        if (block.selectedIds) return block.otherAnswer ? [block.otherAnswer] : [];
        return block.answer?.trim() && !resolveAskChoice(block.answer, block.actions)
          ? [block.answer]
          : [];
      }),
    );
  };
  // The owner's own words for this run: the message they sent (in Rakazo or their own chat app),
  // or the instructions of the routine that started it, then what they typed into its cards. Never a bot, channel or webhook message,
  // or a tool result. These name the sites a run is given, and are all Auto Review sees of a new
  // site's run and of a memory save after outside content.
  let ownerWordsPromise: Promise<string> | undefined;
  const loadOwnerWords = () => {
    ownerWordsPromise ??= (async () => {
      if (run.trigger === BACKGROUND_HELPER_TRIGGER || run.trigger === HELPER_RESULT_TRIGGER) {
        // Delegation inherits privacy; outside speakers cannot authorize owner actions.
        if (messagingChannelRun) return "";
        const origin = await loadRunOrigin(deps.prisma, {
          ...run,
          id: runId,
          botId,
          delegatedFromRunId: run.delegatedFromRunId ?? null,
        });
        const message = origin?.sourceMessage;
        if (
          message?.role !== "user" ||
          message.authorUserId !== run.userId ||
          isUnverifiedSenderClientNonce(message.clientNonce) ||
          message.threadId !== origin?.threadId
        )
          return "";
        return ownerText(storedMessageBlocks(message));
      }
      const started = await startingOwnerWords();
      if (!ownerStartedRun || messagingChannelRun) return started;
      return [started, ...(await ownerTypedAnswers())].filter((text) => text.trim()).join("\n\n");
    })();
    return ownerWordsPromise;
  };
  // The owner's own earlier messages in the chat their message started this run from, oldest
  // first. Only their own chat messages count: never a bot's, a channel member's or a tool's.
  let earlierOwnerMessagesPromise: Promise<string[]> | undefined;
  const loadEarlierOwnerMessages = () => {
    earlierOwnerMessagesPromise ??= (async () => {
      // A chat-app run's message is not loaded with the run, so it is read here by the same checks.
      const sourceId =
        sourceMessage?.id ?? (run.trigger === "messaging" ? run.sourceMessageId : undefined);
      if (
        !run.threadId ||
        !ownerStartedRun ||
        messagingChannelRun ||
        !sourceId ||
        run.trigger === BACKGROUND_HELPER_TRIGGER ||
        run.trigger === HELPER_RESULT_TRIGGER
      )
        return [];
      const source = await deps.prisma.message.findUnique({
        where: { id: sourceId },
        select: { seq: true, threadId: true, authorUserId: true, role: true, createdAt: true },
      });
      if (
        source?.role !== "user" ||
        source.threadId !== run.threadId ||
        source.authorUserId !== run.userId
      )
        return [];
      const rows = await deps.prisma.message.findMany({
        where: {
          threadId: run.threadId,
          role: "user",
          authorUserId: run.userId,
          // A text that may be forged is not the owner's word.
          OR: [
            { clientNonce: null },
            { NOT: { clientNonce: { startsWith: UNVERIFIED_SENDER_NONCE_PREFIX } } },
          ],
          seq: { lt: source.seq },
          createdAt: {
            gte: new Date(source.createdAt.getTime() - REVIEW_OWNER_MESSAGES_WINDOW_MS),
          },
        },
        orderBy: { seq: "desc" },
        // Messages with only files or images hold no words, so look a little further back.
        take: REVIEW_OWNER_MESSAGES * 4,
        select: { id: true, blocks: true },
      });
      const kept: string[] = [];
      for (const row of rows) {
        const read = readMessageBlocks(row);
        // A message that lost entries may have lost the owner's limits, so the reviewer gets no
        // earlier messages rather than a partial history that reads as permission.
        if (!read.intact) return [];
        const text = ownerText(read.blocks);
        if (text.trim()) kept.push(text);
        if (kept.length === REVIEW_OWNER_MESSAGES) break;
      }
      return kept.reverse();
    })();
    return earlierOwnerMessagesPromise;
  };
  // Channel and webhook text this run took in mid-turn is not the owner's. Rows queued
  // before origins were recorded are recognized by their channel message.
  const receivedOutsideMessage = async () =>
    Boolean(
      await deps.prisma.steeringMessage.findFirst({
        where: {
          runId,
          claimedAt: { not: null },
          OR: [
            { originTrigger: { not: null } },
            { message: { blocks: { array_contains: [{ kind: "channel_message" }] } } },
          ],
        },
        select: { id: true },
      }),
    );
  // Routines, webhooks, group/channel messages, or unverified messaging steering claimed
  // mid-turn switch a direct chat to `awayMode`. Verified owner follow-ups from a linked chat
  // app (`originTrigger: "messaging"`, `authorUserId === run.userId`, not SMS or RCS, no
  // `channel_message`) stay direct owner chat.
  const receivedAwaySteering = async () =>
    Boolean(
      await deps.prisma.steeringMessage.findFirst({
        where: {
          runId,
          claimedAt: { not: null },
          OR: [
            { originTrigger: { not: null }, NOT: { originTrigger: "messaging" } },
            { message: { blocks: { array_contains: [{ kind: "channel_message" }] } } },
            {
              originTrigger: "messaging",
              message: {
                OR: [
                  { authorUserId: null },
                  { authorUserId: { not: run.userId } },
                  { clientNonce: { startsWith: UNVERIFIED_SENDER_NONCE_PREFIX } },
                ],
              },
            },
          ],
        },
        select: { id: true },
      }),
    );
  // SMS or RCS text this run took in mid-turn, which cannot prove who sent it.
  const receivedUnverifiedText = async () =>
    Boolean(
      await deps.prisma.steeringMessage.findFirst({
        where: {
          runId,
          claimedAt: { not: null },
          message: { clientNonce: { startsWith: UNVERIFIED_SENDER_NONCE_PREFIX } },
        },
        select: { id: true },
      }),
    );
  return {
    directOwnerChatRun,
    loadApprovalRules,
    forgetApprovalRules,
    loadApprovalModel,
    loadAutoReviewPreference,
    quoteComments,
    loadOwnerWords,
    loadEarlierOwnerMessages,
    receivedOutsideMessage,
    receivedAwaySteering,
    receivedUnverifiedText,
  };
}

function ownerText(blocks: readonly MessageBlock[]) {
  return blocks
    .flatMap((block) =>
      block.kind === "text" && !containsMeetingTranscript(block.text) ? [block.text] : [],
    )
    .join("\n");
}
