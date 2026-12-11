import type { MessageBlock } from "@rakazo/contracts";
import { canonicalPiProviderId, MCP_APP_MIME_TYPE } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  HELPER_RESULT_TRIGGER,
  isApprovalAskBlock,
  isConversationalRun,
  STOPPED_HELPER_RESULT,
  TASK_REPLY_STEERING_ORIGIN,
  taskReplySourceMessageId,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  appendEventInTransaction,
  assertRunCanWriteHistory,
  changeMessageBlocks,
  createThreadMessageInTransaction,
  discardAnsweredSteering,
  loadRunSourceAttachmentMessages,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { withoutDeclinedModels } from "../models/model-ai-recipient.js";
import { resolveModelChoice } from "../models/model-choice.js";
import {
  PINNED_PROVIDER_NOT_CONNECTED,
  validateBotModelChange,
} from "../models/model-selection.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import { chatResourceScope } from "../runs/assembly/run-context.js";
import { runLeaseFor } from "../runs/assembly/run-messages.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { fleetPrepareDeps } from "../runs/turn/run-model.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { listPiCatalog } from "../runtime/pi/models/pi-models.js";
import {
  helperResultText,
  MAX_PARALLEL_SUBAGENTS,
} from "../runtime/pi/tools/pi-runtime-subagent.js";
import {
  backgroundHelperLimitNote,
  HELPER_MODEL_DECLINED,
  helperPrompt,
  resultPrompt,
  SUBAGENT_DELEGATION_UNAVAILABLE,
  startedNote,
} from "./background-helpers.prompt.js";

const RESULT_LIMIT = 12_000;
/**
 * A helper works unattended through one long turn, so nothing else bounds it: no person ends it,
 * and a model with a large window would carry every tool result whole until that window fills.
 */
export const HELPER_RUN_LIMITS = { contextBudgetTokens: 128_000, wrapUpAfterToolCalls: 60 };

// Stop only settles a card, so it brings no job queue.
type HelperDeps = Pick<ExecutorDeps, "prisma"> & {
  events: Pick<ExecutorDeps["events"], "notify">;
  jobs?: ExecutorDeps["jobs"];
};
type HelperBlock = Extract<MessageBlock, { kind: "subagent" }>;

/** Delegation has one behavior in every conversation, without recursive result chains. */
export function backgroundHelpersAllowed(turn: { trigger: string }): boolean {
  return turn.trigger !== HELPER_RESULT_TRIGGER && isConversationalRun(turn.trigger);
}

/** A catalog provider id, including the stored Azure alias. Display labels are not ids. */
function isCatalogProviderId(provider: string): boolean {
  const canonical = canonicalPiProviderId(provider);
  return listPiCatalog().some((entry) => entry.provider === canonical);
}

/**
 * Resolve a caller-supplied pair before a helper exists. The model id is the query, and a
 * `provider/id` string matches the catalog. The provider filter is only a catalog id: a display
 * label would match no connection and then be returned unchanged.
 */
async function resolveHelperModelPin(
  ctx: RunContext,
  modelProvider: string,
  modelId: string,
): Promise<{ provider: string; model: string } | { error: string }> {
  const prepared = await fleetPrepareDeps(ctx.deps, {
    userId: ctx.run.userId,
    spaceId: ctx.run.spaceId,
  });
  const deps = { prisma: prepared.prisma, ...prepared.modelChange };
  const scope = { userId: ctx.run.userId, spaceId: ctx.run.spaceId };
  const chosen = await resolveModelChoice(deps, scope, {
    model: modelId,
    ...(isCatalogProviderId(modelProvider) ? { provider: modelProvider } : {}),
  });
  if (!chosen.ok) return { error: chosen.error };
  const validated = await validateBotModelChange(deps, {
    ...scope,
    provider: chosen.provider,
    model: chosen.model,
  });
  if (!validated.ok) return { error: validated.error };
  if (!validated.provider || !validated.model) return { error: PINNED_PROVIDER_NOT_CONNECTED };
  const choice = { provider: validated.provider, modelId: validated.model };
  if (!(await withoutDeclinedModels(ctx.deps, scope, [choice])).length)
    return { error: HELPER_MODEL_DECLINED };
  return { provider: validated.provider, model: validated.model };
}

export async function startBackgroundHelper(
  ctx: RunContext,
  input: {
    name: string;
    task: string;
    instructions: string;
    modelProvider: string;
    modelId: string;
    executionId: string;
    effectKey: string;
  },
) {
  const { deps, run, runId, bot, thread } = ctx;
  if (!backgroundHelpersAllowed(run)) {
    return {
      error: SUBAGENT_DELEGATION_UNAVAILABLE,
    };
  }
  if (Boolean(input.modelProvider) !== Boolean(input.modelId)) {
    return { error: "model_provider and model_id must both be set" };
  }
  // An inherited parent pin is already stored and is not checked again.
  let modelProvider = input.modelProvider || (run.modelPinned ? run.modelProvider : "");
  let modelId = input.modelId || (run.modelPinned ? run.modelId : "");
  if (input.modelProvider && input.modelId) {
    const resolved = await resolveHelperModelPin(ctx, input.modelProvider, input.modelId);
    if ("error" in resolved) return resolved;
    modelProvider = resolved.provider;
    modelId = resolved.model;
  }
  const clientNonce = `background-helper:${input.effectKey}`;
  const started = { ok: true as const, name: input.name, note: startedNote(input.name) };
  const card: HelperBlock = {
    kind: "subagent",
    agentId: input.executionId,
    name: input.name,
    task: input.task,
    status: "running",
    ...(run.sourceMessageId ? { requestMessageId: run.sourceMessageId } : {}),
  };
  const committed = await deps.prisma.$transaction(async (tx) => {
    // Every start goes through this chat, so its lock makes the replay check and the cap exact
    // even when one turn starts several helpers at once.
    if (thread.groupId)
      await tx.$queryRaw`SELECT id FROM chat_groups WHERE id = ${thread.groupId} FOR NO KEY UPDATE`;
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${thread.id} FOR UPDATE`;
    // The cap belongs to the bot, including starts in different conversations.
    await tx.$queryRaw`SELECT id FROM bots WHERE id = ${bot.id} FOR UPDATE`;
    if (
      await tx.run.findFirst({ where: { spaceId: run.spaceId, clientNonce }, select: { id: true } })
    )
      return null;
    const running = await tx.run.count({
      where: {
        botId: bot.id,
        trigger: BACKGROUND_HELPER_TRIGGER,
        status: { in: [...ACTIVE_RUN_STATUSES] },
      },
    });
    if (running >= MAX_PARALLEL_SUBAGENTS) return "full" as const;
    // Only this turn's live worker may start one, but the card is not part of the turn: a turn
    // ending settles its own helper cards as stopped, while this helper keeps working.
    const parent = await assertRunCanWriteHistory(tx, runId, { lease: runLeaseFor(deps, runId) });
    const message = await createThreadMessageInTransaction(tx, {
      threadId: thread.id,
      role: "bot",
      blocks: [card],
      taskPrivate: parent?.taskPrivate,
      botId: bot.id,
      markUnread: false,
    });
    // The helper's own thread: no chat list shows it, nothing sent to the bot waits behind the
    // helper, and it goes when the bot is deleted. A helper started from a private chat keeps that
    // member on its thread so exports, departures and row security keep its content private too.
    const helperThread = await tx.thread.create({
      data: {
        spaceId: run.spaceId,
        userId: run.userId,
        helperBotId: bot.id,
        ...(ctx.privateMemberUserId ? { memberUserId: ctx.privateMemberUserId } : {}),
      },
      select: { id: true },
    });
    const task = await tx.task.create({
      data: {
        spaceId: run.spaceId,
        botId: bot.id,
        threadId: helperThread.id,
        userId: run.userId,
        prompt: helperPrompt(input),
        status: "queued",
      },
    });
    const helperRun = await tx.run.create({
      data: {
        spaceId: run.spaceId,
        botId: bot.id,
        threadId: helperThread.id,
        taskId: task.id,
        userId: run.userId,
        status: "queued",
        trigger: BACKGROUND_HELPER_TRIGGER,
        taskPrivate: parent?.taskPrivate,
        sourceMessageId: message.id,
        delegatedFromRunId: runId,
        clientNonce,
        ...(modelProvider && modelId ? { modelProvider, modelId, modelPinned: true } : {}),
      },
      select: { id: true },
    });
    // Record the helper's run id on its card so questions and active task replies match by exact id.
    const shown: HelperBlock = { ...card, runId: helperRun.id };
    await tx.message.update({ where: { id: message.id }, data: { blocks: [shown] } });
    const event = await appendEventInTransaction(tx, {
      spaceId: run.spaceId,
      threadId: thread.id,
      botId: bot.id,
      type: "thread.message.created",
      payload: { messageId: message.id, role: "bot", blocks: [shown] },
    });
    // The originating user's files remain available even when the parent never booted
    // its computer. Keep the input on the helper's own history for restart and approval resume.
    const sources = await loadRunSourceAttachmentMessages(tx, {
      threadId: thread.id,
      runId,
      sourceMessageId: run.sourceMessageId,
    });
    // One message per source message, as they came, so the helper reads the newest one's pictures.
    for (const source of sources) {
      const attachments = storedMessageBlocks(source).filter(
        (block) => block.kind === "file" || block.kind === "image",
      );
      if (!attachments.length) continue;
      const input = await createThreadMessageInTransaction(tx, {
        threadId: helperThread.id,
        role: "user",
        authorUserId: run.userId,
        botId: bot.id,
        runId: helperRun.id,
        blocks: attachments,
        markUnread: false,
      });
      await appendEventInTransaction(tx, {
        spaceId: run.spaceId,
        threadId: helperThread.id,
        botId: bot.id,
        runId: helperRun.id,
        type: "thread.message.created",
        payload: { messageId: input.id, role: "user", blocks: attachments },
      });
    }
    return { eventSeq: event.seq, helperRunId: helperRun.id };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (committed === "full") {
    return {
      error: backgroundHelperLimitNote(MAX_PARALLEL_SUBAGENTS),
    };
  }
  if (!committed) return started;
  await deps.events.notify(thread.id, committed.eventSeq);
  await wakeRun(deps.jobs, committed.helperRunId);
  return started;
}

/**
 * Settle a finished helper's card and bring its result back to the chat that started it as a
 * new turn. Each helper returns once; a helper the user stopped only settles its card.
 */
export async function returnHelperOutcome(
  deps: HelperDeps,
  run: {
    id: string;
    spaceId: string;
    botId: string;
    userId: string;
    threadId?: string;
    sourceMessageId?: string | null;
  },
  outcome: { status: "completed" | "failed" | "stopped"; text: string },
) {
  // The card's chat, read first so the lock below can come before any other row.
  const source = run.sourceMessageId
    ? await deps.prisma.message.findUnique({
        where: { id: run.sourceMessageId },
        select: { threadId: true },
      })
    : null;
  const committed = await deps.prisma.$transaction(async (tx) => {
    // Same lock order as clearing chat and task replies: parent thread first, then helper thread.
    if (source) await tx.$queryRaw`SELECT id FROM threads WHERE id = ${source.threadId} FOR UPDATE`;
    const claimed = await tx.run.updateMany({
      where: {
        id: run.id,
        trigger: BACKGROUND_HELPER_TRIGGER,
        status: { in: ["completed", "failed", "cancelled"] },
        botOutcomeReturnedAt: null,
      },
      data: { botOutcomeReturnedAt: new Date() },
    });
    if (claimed.count !== 1 || !source || !run.sourceMessageId) return null;
    const helperThreadId =
      run.threadId ??
      (await tx.run.findUnique?.({ where: { id: run.id }, select: { threadId: true } }))?.threadId;
    if (helperThreadId && helperThreadId !== source.threadId) {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${helperThreadId} FOR UPDATE`;
    }
    const card = await tx.message.findFirst({
      where: { id: run.sourceMessageId, threadId: source.threadId },
      select: {
        id: true,
        threadId: true,
        blocks: true,
        taskPrivate: true,
        thread: {
          select: {
            groupId: true,
            memberUserId: true,
            group: {
              select: {
                archivedAt: true,
                members: { where: { botId: run.botId }, select: { botId: true } },
              },
            },
          },
        },
      },
    });
    // Collect any unconsumed or unanswered task replies queued inside the helper's own thread.
    // Completed helpers answered everything they claimed; failed or expired helpers forward every
    // reply not already answered by a saved helper reply; stopped helpers clear their queue.
    const forwardReplies: Array<{
      messageId: string;
      userId: string;
      modelProvider: string | null;
      modelId: string | null;
      thinkingLevel: string | null;
    }> = [];
    if (helperThreadId && tx.steeringMessage) {
      if (outcome.status === "stopped") {
        await tx.steeringMessage.deleteMany({
          where: { message: { threadId: helperThreadId } },
        });
      } else {
        if (outcome.status === "failed") {
          const lastReply = await discardAnsweredSteering(tx, {
            threadId: helperThreadId,
            runId: run.id,
          });
          const answers = await tx.event.findMany({
            where: { runId: run.id, threadId: source.threadId, type: "run.task_reply.answered" },
            select: { payload: true },
          });
          const unanswered = answers.flatMap(({ payload }) => {
            if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
            return typeof payload.messageId === "string" &&
              typeof payload.nextMessageSeq === "number" &&
              (lastReply === null || payload.nextMessageSeq > lastReply)
              ? [payload.messageId]
              : [];
          });
          if (unanswered.length) {
            const pin = await tx.run.findUniqueOrThrow({
              where: { id: run.id },
              select: {
                modelPinned: true,
                modelProvider: true,
                modelId: true,
                thinkingLevel: true,
              },
            });
            for (const messageId of unanswered) {
              forwardReplies.push({
                messageId,
                userId: run.userId,
                modelProvider: pin.modelPinned ? pin.modelProvider : null,
                modelId: pin.modelPinned ? pin.modelId : null,
                thinkingLevel: pin.modelPinned ? pin.thinkingLevel : null,
              });
            }
          }
        }
        const steering = await tx.steeringMessage.findMany({
          where: {
            message: { threadId: helperThreadId },
            ...(outcome.status === "completed" ? { claimedAt: null } : {}),
          },
          select: {
            id: true,
            userId: true,
            modelProvider: true,
            modelId: true,
            thinkingLevel: true,
            message: { select: { clientNonce: true } },
          },
          orderBy: [{ message: { seq: "asc" } }, { id: "asc" }],
        });
        if (steering.length > 0) {
          for (const { message, userId, modelProvider, modelId, thinkingLevel } of steering) {
            const messageId = taskReplySourceMessageId(message.clientNonce);
            if (messageId)
              forwardReplies.push({ messageId, userId, modelProvider, modelId, thinkingLevel });
          }
          await tx.steeringMessage.deleteMany({
            where: { id: { in: steering.map((row) => row.id) } },
          });
        }
      }
    }
    const blocks = card ? storedMessageBlocks(card) : [];
    const helper = blocks.find((block): block is HelperBlock => block.kind === "subagent");
    // The chat was cleared since: nothing is left to settle or answer.
    if (!card || !helper) return null;
    if (outcome.status !== "completed") {
      const requests = await tx.message.findMany({
        where: { threadId: card.threadId, runId: run.id, role: "bot" },
        select: { id: true, blocks: true },
      });
      for (const request of requests) {
        const denied = changeMessageBlocks(request, (block) =>
          block.kind === "ask" && isApprovalAskBlock(block) && block.status !== "answered"
            ? { ...block, status: "answered" as const, answer: "deny" }
            : block,
        );
        if (!denied) continue;
        await tx.message.update({
          where: { id: request.id },
          data: { blocks: denied.stored },
        });
        await appendEventInTransaction(tx, {
          spaceId: run.spaceId,
          threadId: card.threadId,
          botId: run.botId,
          type: "thread.message.updated",
          runId: run.id,
          allowCancelledRun: true,
          payload: { messageId: request.id, role: "bot", blocks: denied.blocks },
        });
      }
    }
    const result =
      outcome.status === "stopped"
        ? STOPPED_HELPER_RESULT
        : helperResultText(outcome.text.trim() || "done.", undefined, RESULT_LIMIT);
    const completedAt = new Date().toISOString();
    const settle = async (filesMessageId?: string) => {
      const settled: HelperBlock = {
        ...helper,
        status: outcome.status === "completed" ? "completed" : "failed",
        progress: undefined,
        result,
        completedAt,
        ...(filesMessageId ? { filesMessageId } : {}),
      };
      const next = changeMessageBlocks(card, (block) => (block === helper ? settled : block));
      if (!next) return null;
      await tx.message.update({ where: { id: card.id }, data: { blocks: next.stored } });
      const event = await appendEventInTransaction(tx, {
        spaceId: run.spaceId,
        threadId: card.threadId,
        botId: run.botId,
        type: "thread.message.updated",
        payload: { messageId: card.id, role: "bot", blocks: next.blocks },
      });
      return { threadId: card.threadId, eventSeq: event.seq };
    };
    if (
      outcome.status === "stopped" ||
      (card.thread?.group && (card.thread.group.archivedAt || !card.thread.group.members.length))
    )
      return settle();
    // Like the cloud-agent wake: only for a person still in the space and a bot still active
    // there. In a shared space that bot may be another member's; the turn runs as this person.
    const [member, bot] = await Promise.all([
      tx.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId: run.spaceId, userId: run.userId } },
        select: { id: true },
      }),
      tx.bot.findFirst({
        where: { id: run.botId, spaceId: run.spaceId, archivedAt: null },
        select: { id: true },
      }),
    ]);
    if (!member || !bot) return settle();
    const task = await tx.task.create({
      data: {
        spaceId: run.spaceId,
        botId: run.botId,
        threadId: card.threadId,
        userId: run.userId,
        prompt: resultPrompt(helper.name, outcome.status, result),
        status: "queued",
      },
    });
    const wake = await tx.run.create({
      data: {
        spaceId: run.spaceId,
        botId: run.botId,
        threadId: card.threadId,
        taskId: task.id,
        userId: run.userId,
        status: "queued",
        trigger: HELPER_RESULT_TRIGGER,
        taskPrivate: card.taskPrivate,
        delegatedFromRunId: run.id,
        clientNonce: `helper-result:${run.id}`,
      },
      select: { id: true },
    });
    // Forward unconsumed/unanswered task replies to the parent chat as detached task-reply
    // steering (never attached to the helper-result wake, so external linked chats never receive
    // private replies and the continuation scheduler runs them in their own task bucket right after).
    if (forwardReplies.length > 0 && tx.steeringMessage) {
      const sourceIds = forwardReplies.map((row) => row.messageId);
      const existing = new Set(
        (
          await tx.message.findMany({
            where: { id: { in: sourceIds }, threadId: card.threadId },
            select: { id: true },
          })
        ).map((message) => message.id),
      );
      const rows = forwardReplies.filter((row) => existing.has(row.messageId));
      if (rows.length > 0) {
        await tx.steeringMessage.createMany({
          data: rows.map((row) => ({
            messageId: row.messageId,
            botId: run.botId,
            userId: row.userId,
            runId: null,
            originTrigger: TASK_REPLY_STEERING_ORIGIN,
            ...(row.modelProvider && row.modelId
              ? {
                  modelProvider: row.modelProvider,
                  modelId: row.modelId,
                  thinkingLevel: row.thinkingLevel,
                }
              : {}),
          })),
          skipDuplicates: true,
        });
      }
    }
    // Only the helper's own thread: whatever it already posted to this chat (an ask) is there.
    const replies = await tx.message.findMany({
      where: { runId: run.id, role: "bot", threadId: { not: card.threadId } },
      orderBy: { seq: "asc" },
      select: { id: true, blocks: true },
    });
    const attachments = await shownInParentChat(
      tx,
      run,
      {
        groupId: card.thread?.groupId ?? null,
        memberUserId: card.thread?.memberUserId ?? null,
      },
      replies.flatMap((reply) => storedMessageBlocks(reply)),
    );
    let outputMessageId: string | undefined;
    if (attachments.length) {
      const attached = await createThreadMessageInTransaction(tx, {
        threadId: card.threadId,
        botId: run.botId,
        role: "bot",
        runId: wake.id,
        blocks: attachments,
      });
      await appendEventInTransaction(tx, {
        spaceId: run.spaceId,
        threadId: card.threadId,
        botId: run.botId,
        runId: wake.id,
        type: "thread.message.created",
        payload: { messageId: attached.id, role: "bot", blocks: attachments },
      });
      outputMessageId = attached.id;
    }
    const settled = await settle(outputMessageId);
    return settled ? { ...settled, wakeRunId: wake.id } : null;
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (!committed) return;
  await deps.events.notify(committed.threadId, committed.eventSeq);
  if ("wakeRunId" in committed && committed.wakeRunId && deps.jobs) {
    await wakeRun(deps.jobs, committed.wakeRunId);
  }
}

type ShownBlock = Extract<
  MessageBlock,
  { kind: "file" | "image" | "app" | "products" | "chart" | "page" }
>;
const SHOWN_KINDS = new Set<MessageBlock["kind"]>([
  "file",
  "image",
  "app",
  "products",
  "chart",
  "page",
]);

/**
 * What a helper showed that its parent chat shows too: files, images, widgets, product cards,
 * charts and the latest card of each page, never its private text or steps. A widget or page is
 * forwarded only when this bot made it for this chat's group (or no group), in this Space, and a
 * page from a member's private chat only into that chat.
 */
async function shownInParentChat(
  tx: Prisma.TransactionClient,
  run: { spaceId: string; botId: string; userId: string },
  chat: { groupId: string | null; memberUserId: string | null },
  blocks: MessageBlock[],
): Promise<ShownBlock[]> {
  const { groupId, memberUserId } = chat;
  const kept = blocks.filter((block): block is ShownBlock => SHOWN_KINDS.has(block.kind));
  // Each page keeps only its newest version's card, where that card came.
  const latest = new Map<string, ShownBlock & { kind: "page" }>();
  for (const block of kept) {
    if (block.kind !== "page") continue;
    const shown = latest.get(block.pageId);
    if (!shown || block.version >= shown.version) latest.set(block.pageId, block);
  }
  const candidates = kept.filter(
    (block) => block.kind !== "page" || latest.get(block.pageId) === block,
  );
  const appIds = candidates.flatMap((block) => (block.kind === "app" ? [block.artifactId] : []));
  const pageIds = candidates.flatMap((block) => (block.kind === "page" ? [block.pageId] : []));
  // Not by run: identical widget HTML is stored once and reused by later runs.
  const apps = appIds.length
    ? await tx.artifact.findMany({
        where: {
          id: { in: appIds },
          spaceId: run.spaceId,
          botId: run.botId,
          groupId,
          memberUserId,
          mimeType: MCP_APP_MIME_TYPE,
        },
        select: { id: true },
      })
    : [];
  const ownPages = pageIds.length
    ? await tx.page.findMany({
        where: {
          id: { in: pageIds },
          ...chatResourceScope({ ...run, groupId, memberUserId }),
        },
        select: { id: true },
      })
    : [];
  const appOk = new Set(apps.map(({ id }) => id));
  const pageOk = new Set(ownPages.map(({ id }) => id));
  return candidates.filter(
    (block) =>
      (block.kind !== "app" || appOk.has(block.artifactId)) &&
      (block.kind !== "page" || pageOk.has(block.pageId)),
  );
}
