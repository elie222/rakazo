import { MessageBlock } from "@rakazo/contracts";
import {
  addressedBots,
  BOT_MESSAGE_MAX_HOPS,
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
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  touchGroupUpdatedAt,
  withTransactionRetry,
} from "@rakazo/db";
import { runLeaseFor } from "../runs/assembly/run-messages.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";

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
    /** The source run has completed, and the handoff follows this reply of its. */
    afterReply?: { messageId: string };
  },
) {
  const lease = input.afterReply ? undefined : runLeaseFor(deps, run.id);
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
    const group = await tx.chatGroup.findFirst({
      where: { id: groupId, spaceId: run.spaceId, archivedAt: null },
      include: {
        thread: { select: { id: true } },
        members: {
          where: { bot: { archivedAt: null } },
          include: { bot: { select: { id: true, name: true } } },
          orderBy: { createdAt: "asc" },
        },
      },
    });
    if (!group?.thread) return { error: "group is no longer available" } as const;
    const targetThreadId = group.thread.id;
    // Match message_bot's lock order and serialize source cancellation/clearing with delivery.
    for (const threadId of [...new Set([run.threadId, targetThreadId])].sort()) {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
    }
    const activeSource = await tx.run.findFirst({
      where: {
        id: run.id,
        spaceId: run.spaceId,
        threadId: run.threadId,
        botId: run.botId,
        userId: run.userId,
        status: input.afterReply ? "completed" : "running",
      },
      select: {
        id: true,
        thread: { select: { groupId: true } },
        sourceMessage: { select: { blocks: true } },
      },
    });
    if (!activeSource) return { error: "source run is no longer active" } as const;
    // A cleared chat takes the reply with it; the stage it addressed is gone too.
    if (
      input.afterReply &&
      !(await tx.message.findFirst({
        where: { id: input.afterReply.messageId, threadId: run.threadId, runId: run.id },
        select: { id: true },
      }))
    ) {
      return { error: "the reply is no longer in the chat" } as const;
    }
    await assertRunCanWriteHistory(tx, run.id, { lease });
    const inGroup = targetThreadId === run.threadId;
    if (!inGroup && activeSource.thread.groupId) {
      return { error: "group handoffs must stay in the current group" } as const;
    }
    if (!group.members.some((member) => member.bot.id === run.botId)) {
      return { error: "source bot is no longer a group member" } as const;
    }

    // A group stage has one owner, except that a finished reply wakes each member it names; an
    // outside turn can send several independent tasks.
    const deliveryKey = `group-handoff:${
      inGroup
        ? input.afterReply
          ? `${run.id}:${input.bot_id}`
          : run.id
        : (input.deliveryKey ?? run.id)
    }`;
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
      lease: inGroup ? lease : undefined,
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
      lease: inGroup ? lease : undefined,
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
    ok: true,
    botId: committed.botId,
    runId: committed.runId,
    groupId,
    groupName: committed.groupName,
    note: committed.inGroup
      ? "Handoff recorded. End this turn without narrating it; the next bot owns the next stage."
      : "Handoff recorded in the selected group. The next bot will reply there. Continue any independent work.",
  };
}

/**
 * Each member a group reply or this run's handoff @mentions takes the next stage, as a person's
 * mentions would wake them; a member the run already handed to is not woken twice. The caller
 * has checked that the run may call handoff_to_bot.
 */
export async function handoffToAddressedMembers(
  deps: Pick<ExecutorDeps, "prisma" | "events" | "jobs" | "runLease">,
  run: Parameters<typeof handoffToGroupBot>[1],
  groupId: string,
  reply: { messageId?: string; bubbles: string[] },
) {
  const posted = await deps.prisma.message.findMany({
    where: { threadId: run.threadId, runId: run.id },
    orderBy: { createdAt: "asc" },
    select: { id: true, blocks: true },
  });
  const handoffs = posted.flatMap((message) =>
    storedMessageBlocks(message).flatMap((block) =>
      block.kind === "handoff" ? [{ messageId: message.id, ...block }] : [],
    ),
  );
  const anchor = reply.messageId ?? handoffs.at(-1)?.messageId;
  if (!anchor) return [];
  // A mention copied from the message this run answers was already acted on; only the run's own
  // words address anyone. Without this, two bots that quote each other wake each other forever.
  const source = await deps.prisma.run.findUnique({
    where: { id: run.id },
    select: {
      task: { select: { prompt: true } },
      sourceMessage: { select: { id: true, blocks: true } },
    },
  });
  const quoted = [
    source?.task?.prompt,
    ...(source?.sourceMessage ? storedMessageBlocks(source.sourceMessage) : []).map((block) =>
      "text" in block && typeof block.text === "string" ? block.text : undefined,
    ),
  ].flatMap((text) => (text?.trim() ? [text.trim()] : []));
  const texts = [...reply.bubbles, ...handoffs.map((handoff) => handoff.text)].map((text) =>
    quoted.reduce((left, copied) => left.split(copied).join(" "), text),
  );
  if (!texts.some((text) => text.includes("@"))) return [];
  const members = await deps.prisma.chatGroupMember.findMany({
    where: { groupId, group: { spaceId: run.spaceId }, bot: { archivedAt: null } },
    select: { bot: { select: { id: true, name: true } } },
  });
  const woken = new Set(handoffs.map((handoff) => handoff.toBotId));
  const recipients = addressedBots(
    texts,
    members.map((member) => member.bot),
  ).filter((addressed) => addressed.bot.id !== run.botId && !woken.has(addressed.bot.id));
  if (!recipients.length) return [];
  // The hop limit bounds one chain; this bounds them all, since each reply can wake several.
  const lastPerson = await deps.prisma.message.findFirst({
    where: { threadId: run.threadId, role: "user" },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  let started = await deps.prisma.run.count({
    where: {
      threadId: run.threadId,
      trigger: "follow_up",
      ...(lastPerson ? { createdAt: { gt: lastPerson.createdAt } } : {}),
    },
  });
  const results = [];
  for (const addressed of recipients) {
    if (started >= BOT_MESSAGE_MAX_HOPS) {
      results.push({ error: "this group turn has started its most bot turns" } as const);
      break;
    }
    // Nobody is left to retry a handoff that follows a finished reply; its delivery key makes a
    // second attempt safe. One recipient's failure does not cost the others theirs.
    const result = await withTransactionRetry(() =>
      handoffToGroupBot(deps, run, groupId, {
        bot_id: addressed.bot.id,
        message:
          addressed.text.length > BOT_MESSAGE_MAX_LENGTH
            ? // A paragraph's request tends to close it, so a long one keeps its end.
              `…${addressed.text.slice(-(BOT_MESSAGE_MAX_LENGTH - 1))}`
            : addressed.text,
        afterReply: { messageId: anchor },
      }),
    ).catch((error: unknown) => ({
      error: error instanceof Error ? error.message : String(error),
    }));
    if ("ok" in result) started++;
    results.push(result);
  }
  return results;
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
