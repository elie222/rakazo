import { MessageBlock } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  BOT_MESSAGE_MAX_LENGTH,
  BOT_MESSAGE_TOO_LONG,
  botMessageContext,
  botMessageHopExhausted,
  mentionSpans,
  nextBotMessageHop,
  renderBotGroupDirectory,
  renderGroupMembersContext,
  resolveBotAddress,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  appendEventInTransaction,
  assertRunCanWriteHistory,
  createThreadMessageInTransaction,
  IsolationError,
  lockSpaceGroup,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  touchGroupUpdatedAt,
} from "@rakazo/db";
import { runLeaseFor } from "../runs/assembly/run-messages.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";

type GroupHandoffRunRef = {
  id: string;
  spaceId: string;
  threadId: string;
  botId: string;
  userId: string;
};

function loadHandoffGroup(db: Pick<PrismaClient, "chatGroup">, spaceId: string, groupId: string) {
  return db.chatGroup.findFirst({
    where: { id: groupId, spaceId, archivedAt: null },
    include: {
      thread: { select: { id: true } },
      members: {
        where: { bot: { archivedAt: null } },
        include: { bot: { select: { id: true, name: true } } },
        orderBy: { createdAt: "asc" },
      },
    },
  });
}

function loadActiveSourceRun(db: Pick<PrismaClient, "run">, run: GroupHandoffRunRef) {
  return db.run.findFirst({
    where: {
      id: run.id,
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      userId: run.userId,
      status: "running",
    },
    select: {
      id: true,
      groupReplyOptional: true,
      sourceMessageId: true,
      steeringMessages: {
        where: { claimedAt: { not: null } },
        select: { messageId: true },
      },
      thread: { select: { groupId: true } },
      sourceMessage: { select: { blocks: true } },
    },
  });
}

function untaggedSourceMessageIds(source: {
  sourceMessageId: string | null;
  steeringMessages?: Array<{ messageId: string }>;
}): string[] {
  return [
    ...new Set(
      [
        source.sourceMessageId,
        ...(source.steeringMessages ?? []).map((item) => item.messageId),
      ].filter((id): id is string => Boolean(id)),
    ),
  ];
}

async function findBusyUntaggedTeammate(
  db: Pick<PrismaClient, "run" | "steeringMessage">,
  params: {
    spaceId: string;
    threadId: string;
    targetId: string;
    targetName: string;
    sourceMessageIds: string[];
  },
): Promise<string | null> {
  if (params.sourceMessageIds.length === 0) return null;
  const siblingRun = await db.run.findFirst({
    where: {
      spaceId: params.spaceId,
      threadId: params.threadId,
      botId: params.targetId,
      status: { in: [...ACTIVE_RUN_STATUSES] },
      OR: [
        { sourceMessageId: { in: params.sourceMessageIds } },
        { steeringMessages: { some: { messageId: { in: params.sourceMessageIds } } } },
      ],
    },
    select: { id: true },
  });
  const pendingSteering = siblingRun
    ? null
    : await db.steeringMessage.findFirst({
        where: {
          botId: params.targetId,
          runId: null,
          messageId: { in: params.sourceMessageIds },
        },
        select: { id: true },
      });
  if (!siblingRun && !pendingSteering) return null;
  return `${params.targetName} is still handling this message; wait for its turn to finish before handing off a next stage`;
}

/**
 * Pre-checks whether an untagged in-group handoff target is still active on the same user
 * message, so the tool can refuse before copying attachments or posting interim narration.
 * `handoffToGroupBot` re-checks under the group and thread locks.
 */
export async function checkGroupHandoffTargetBusy(
  prisma: Pick<PrismaClient, "chatGroup" | "message" | "run" | "steeringMessage">,
  run: {
    id: string;
    spaceId: string;
    threadId: string;
    botId: string;
    userId: string;
  },
  groupId: string,
  input: { bot_id?: string; confirm_name?: string },
): Promise<{ error: string } | null> {
  const group = await loadHandoffGroup(prisma, run.spaceId, groupId);
  if (!group?.thread || group.thread.id !== run.threadId) return null;
  const existing = await prisma.message.findUnique({
    where: {
      threadId_clientNonce: { threadId: group.thread.id, clientNonce: `group-handoff:${run.id}` },
    },
    select: { id: true },
  });
  if (existing) return null;
  const target = resolveBotAddress(
    group.members.map((member) => member.bot),
    { botId: input.bot_id, name: input.confirm_name },
  );
  if (!target || target.id === run.botId) return null;
  const activeSource = await loadActiveSourceRun(prisma, run);
  if (!activeSource?.groupReplyOptional) return null;
  const busyError = await findBusyUntaggedTeammate(prisma, {
    spaceId: run.spaceId,
    threadId: group.thread.id,
    targetId: target.id,
    targetName: target.name,
    sourceMessageIds: untaggedSourceMessageIds(activeSource),
  });
  return busyError ? { error: busyError } : null;
}

export async function handoffToGroupBot(
  deps: Pick<ExecutorDeps, "prisma" | "events" | "jobs" | "runLease">,
  run: {
    id: string;
    spaceId: string;
    threadId: string;
    botId: string;
    userId: string;
  },
  groupId: string,
  input: {
    bot_id?: string;
    confirm_name?: string;
    message: string;
    deliveryKey?: string;
    /** Saved attachments, shown on the handoff and copied to the next bot's computer. */
    files?: Array<Extract<MessageBlock, { kind: "image" | "file" }>>;
  },
) {
  const text = input.message.trim();
  if (!text) {
    return { error: `message must contain 1 to ${BOT_MESSAGE_MAX_LENGTH} characters` } as const;
  }
  if (text.length > BOT_MESSAGE_MAX_LENGTH) return { error: BOT_MESSAGE_TOO_LONG } as const;
  const committed = await deps.prisma.$transaction(async (tx) => {
    try {
      await lockSpaceGroup(tx, run, groupId);
    } catch (error) {
      if (error instanceof IsolationError)
        return { error: "group is no longer available" } as const;
      throw error;
    }
    const group = await loadHandoffGroup(tx, run.spaceId, groupId);
    if (!group?.thread) return { error: "group is no longer available" } as const;
    const targetThreadId = group.thread.id;
    // Match message_bot's lock order and serialize source cancellation/clearing with delivery.
    for (const threadId of [...new Set([run.threadId, targetThreadId])].sort()) {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
    }
    const activeSource = await loadActiveSourceRun(tx, run);
    if (!activeSource) return { error: "source run is no longer active" } as const;
    await assertRunCanWriteHistory(tx, run.id, { lease: runLeaseFor(deps, run.id) });
    const inGroup = targetThreadId === run.threadId;
    if (!inGroup && activeSource.thread.groupId) {
      return { error: "group handoffs must stay in the current group" } as const;
    }
    if (!group.members.some((member) => member.bot.id === run.botId)) {
      return { error: "source bot is no longer a group member" } as const;
    }

    // A group stage has one owner; an outside turn can send several independent tasks.
    const deliveryKey = `group-handoff:${inGroup ? run.id : (input.deliveryKey ?? run.id)}`;
    const existing = await tx.message.findUnique({
      where: { threadId_clientNonce: { threadId: targetThreadId, clientNonce: deliveryKey } },
      select: {
        id: true,
        sourceRuns: {
          orderBy: { createdAt: "asc" },
          take: 1,
          select: { id: true, botId: true },
        },
      },
    });
    if (existing) {
      const nextRun = existing.sourceRuns[0];
      const event = await tx.event.findFirst({
        where: {
          threadId: targetThreadId,
          type: "group.handoff",
          payload: { path: ["messageId"], equals: existing.id },
        },
        orderBy: { seq: "desc" },
        select: { seq: true },
      });
      if (!nextRun || !event) return { error: "recorded handoff is incomplete" } as const;
      return {
        ok: true,
        botId: nextRun.botId,
        runId: nextRun.id,
        eventSeq: event.seq,
        threadId: targetThreadId,
        inGroup,
        groupName: group.name,
      } as const;
    }

    const target = resolveBotAddress(
      group.members.map((member) => member.bot),
      {
        botId: input.bot_id,
        name: input.confirm_name,
      },
    );
    if (!target) return { error: "handoff target is not a group member" } as const;
    const targetId = target.id;
    if (targetId === run.botId) return { error: "cannot hand off to yourself" } as const;

    // An untagged group message already started every member, so refuse handing off to a
    // teammate whose turn for that message (or a steered untagged follow-up) is still active;
    // once it finishes, a handoff can start the next stage.
    if (inGroup && activeSource.groupReplyOptional) {
      const busyError = await findBusyUntaggedTeammate(tx, {
        spaceId: run.spaceId,
        threadId: targetThreadId,
        targetId,
        targetName: target.name,
        sourceMessageIds: untaggedSourceMessageIds(activeSource),
      });
      if (busyError) return { error: busyError } as const;
    }

    let sourceBlocks: MessageBlock[] = [];
    if (activeSource.sourceMessage) {
      const parsedSource = MessageBlock.array().safeParse(activeSource.sourceMessage.blocks);
      if (!parsedSource.success) {
        return { error: "cannot verify the group handoff chain" } as const;
      }
      sourceBlocks = parsedSource.data;
    }
    const sourceHandoff = sourceBlocks.find(
      (block): block is Extract<MessageBlock, { kind: "handoff" }> => block.kind === "handoff",
    );
    const hop = nextBotMessageHop(sourceHandoff?.hop ?? botMessageContext(sourceBlocks)?.hop);
    if (botMessageHopExhausted(hop)) {
      return {
        error:
          "group handoff limit reached for this chain; finish the current stage in the shared thread instead",
      } as const;
    }

    const handoffBlock: MessageBlock = {
      kind: "handoff",
      fromBotId: run.botId,
      toBotId: targetId,
      // History shows a handoff as its text alone, so the text names who takes over.
      text: mentionSpans(text, [target.name]).some((mention) => mention.start === 0)
        ? text
        : `@${target.name} ${text}`,
      hop,
    };
    const message = await createThreadMessageInTransaction(tx, {
      threadId: targetThreadId,
      role: "bot",
      blocks: [handoffBlock, ...(input.files ?? [])],
      botId: run.botId,
      runId: inGroup ? run.id : undefined,
      clientNonce: deliveryKey,
      lease: inGroup ? runLeaseFor(deps, run.id) : undefined,
    });
    const task = await tx.task.create({
      data: {
        spaceId: run.spaceId,
        botId: targetId,
        threadId: targetThreadId,
        userId: run.userId,
        prompt: text,
        status: "queued",
      },
    });
    const nextRun = await tx.run.create({
      data: {
        spaceId: run.spaceId,
        botId: targetId,
        threadId: targetThreadId,
        taskId: task.id,
        userId: run.userId,
        status: "queued",
        trigger: "follow_up",
        sourceMessageId: message.id,
      },
    });
    const event = await appendEventInTransaction(tx, {
      spaceId: run.spaceId,
      threadId: targetThreadId,
      botId: run.botId,
      type: "group.handoff",
      runId: inGroup ? run.id : undefined,
      lease: inGroup ? runLeaseFor(deps, run.id) : undefined,
      payload: {
        messageId: message.id,
        fromBotId: run.botId,
        toBotId: targetId,
        text,
      },
    });
    await touchGroupUpdatedAt(tx, groupId);
    return {
      ok: true,
      botId: targetId,
      runId: nextRun.id,
      eventSeq: event.seq,
      threadId: targetThreadId,
      inGroup,
      groupName: group.name,
    } as const;
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if ("error" in committed) return committed;
  await deps.events.notify(committed.threadId, committed.eventSeq);
  await wakeRun(deps.jobs, committed.runId);
  return {
    ok: true as const,
    botId: committed.botId,
    runId: committed.runId,
    groupId,
    groupName: committed.groupName,
    note: committed.inGroup
      ? "Handoff recorded. End this turn without narrating it; the next bot owns the next stage."
      : "Handoff recorded in the selected group. The next bot will reply there. Continue any independent work.",
  };
}

export async function loadGroupContext(
  prisma: PrismaClient,
  groupId: string,
  self: { id: string; name: string },
  sharedSpace = false,
): Promise<string | undefined> {
  const group = await prisma.chatGroup.findUnique({
    where: { id: groupId },
    include: {
      members: {
        where: { bot: { archivedAt: null } },
        include: {
          bot: { select: { id: true, name: true, description: true } },
        },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!group) return undefined;
  return renderGroupMembersContext(
    group.name,
    group.members.map((member) => member.bot),
    self,
    sharedSpace,
  );
}

/** Only the current bot's active groups in its space are discoverable. */
export async function loadBotGroupDirectory(
  prisma: PrismaClient,
  actor: { botId: string; spaceId: string },
): Promise<string | undefined> {
  const groups = await prisma.chatGroup.findMany({
    where: {
      spaceId: actor.spaceId,
      archivedAt: null,
      members: { some: { botId: actor.botId, bot: { archivedAt: null } } },
      thread: { isNot: null },
    },
    select: {
      id: true,
      name: true,
      members: {
        where: { bot: { archivedAt: null } },
        select: { bot: { select: { id: true, name: true } } },
        orderBy: { createdAt: "asc" },
      },
    },
    orderBy: { createdAt: "asc" },
    take: 40,
  });
  return renderBotGroupDirectory(
    groups.map((group) => ({
      id: group.id,
      name: group.name,
      members: group.members.map((member) => member.bot),
    })),
  );
}
