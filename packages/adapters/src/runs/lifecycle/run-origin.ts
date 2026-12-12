import type { MessageBlock } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  HELPER_RESULT_TRIGGER,
  isQuestionAskBlock,
  RUN_ORIGIN_UNAUTHORIZED_ERROR,
} from "@rakazo/core";
import type { PrismaClient, Run } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";

type RunOrigin = Pick<
  Run,
  "id" | "botId" | "spaceId" | "userId" | "trigger" | "delegatedFromRunId"
>;

export class RunOriginUnauthorizedError extends Error {
  constructor() {
    super(RUN_ORIGIN_UNAUTHORIZED_ERROR);
    this.name = "RunOriginUnauthorizedError";
  }
}

export function isDelegatedRun(trigger: string): boolean {
  return trigger === BACKGROUND_HELPER_TRIGGER || trigger === HELPER_RESULT_TRIGGER;
}

function isTypedAnswerBlock(block: MessageBlock): boolean {
  return block.kind === "ask" && block.status === "answered" && Boolean(block.answerMessageId);
}

function isAnsweredQuestionBlock(block: MessageBlock): boolean {
  return (
    block.kind === "ask" &&
    isQuestionAskBlock(block) &&
    !block.settingsUpdate &&
    block.status === "answered" &&
    !block.dismissed &&
    !block.expired &&
    Boolean(block.answer?.trim())
  );
}

async function hasBotReplyBlock(
  loadReplies: () => Promise<Array<{ id: string; blocks: unknown }>>,
  predicate: (block: MessageBlock) => boolean,
): Promise<boolean> {
  const replies = await loadReplies();
  return replies.some((reply) => storedMessageBlocks(reply).some(predicate));
}

function replyLoader(prisma: PrismaClient, run: Pick<Run, "id" | "threadId">) {
  let repliesPromise: Promise<Array<{ id: string; blocks: unknown }>> | undefined;
  const loadReplies = () =>
    (repliesPromise ??= prisma.message.findMany({
      where: { runId: run.id, threadId: run.threadId, role: "bot" },
      select: { id: true, blocks: true },
    }));
  return loadReplies;
}

export function retiredByTypedAnswer(prisma: PrismaClient, run: Pick<Run, "id" | "threadId">) {
  return hasBotReplyBlock(replyLoader(prisma, run), isTypedAnswerBlock);
}

/** Resolve the conversation that authorized delegation, including after restart or a result wake. */
export async function loadRunOrigin(prisma: PrismaClient, run: RunOrigin) {
  if (!isDelegatedRun(run.trigger)) return null;
  let id = run.delegatedFromRunId;
  for (let depth = 0; id && depth < 2; depth++) {
    const origin = await prisma.run.findFirst({
      where: { id, botId: run.botId, spaceId: run.spaceId, userId: run.userId },
      include: {
        thread: {
          include: {
            group: {
              select: {
                archivedAt: true,
                members: { where: { botId: run.botId }, select: { botId: true } },
              },
            },
          },
        },
        sourceMessage: true,
      },
    });
    if (!origin) return null;
    const loadReplies = replyLoader(prisma, origin);
    if (origin.status === "cancelled") {
      // Typing an answer retires a waiting parent, without revoking its delegated work.
      if (!(await hasBotReplyBlock(loadReplies, isTypedAnswerBlock))) return null;
    }
    if (
      origin.thread?.groupId &&
      (!origin.thread.group ||
        origin.thread.group.archivedAt ||
        !origin.thread.group.members.length)
    )
      return null;
    if (!isDelegatedRun(origin.trigger)) {
      if (!origin.sourceMessage) {
        if (
          origin.trigger === "user" &&
          (await hasBotReplyBlock(loadReplies, isAnsweredQuestionBlock))
        )
          return origin;
        if (["user", "follow_up", "messaging"].includes(origin.trigger)) return null;
      }
      return origin;
    }
    id = origin.delegatedFromRunId;
  }
  return null;
}
