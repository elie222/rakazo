import type { MessageBlock, PublicTask, TaskStatus } from "@rakazo/contracts";
import { AGENT_IMPORT_ASK_ACTION_ID } from "@rakazo/contracts";
import {
  askOptionLetter,
  chatAppTakeoverText,
  isQuestionAskBlock,
  isToolQuestionOpen,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { safeIsSpaceOwner, storedMessageBlocks } from "@rakazo/db";

const RUN_TASK_STATUS: Record<string, TaskStatus> = {
  queued: "working",
  leased: "working",
  running: "working",
  waiting_input: "needs_input",
  waiting_takeover: "needs_input",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
};

export function publicTaskStatus(runStatus: string | undefined): TaskStatus {
  return (runStatus && RUN_TASK_STATUS[runStatus]) || "working";
}

/** A pending integration question still inside its deadline; past it, the answer is refused. */
function openToolQuestion(
  block: MessageBlock,
): block is Extract<MessageBlock, { kind: "tool_question" }> {
  return isToolQuestionOpen(block) && block.kind === "tool_question" && Boolean(block.question);
}

/** A question carries its detail and options; an approval or secret request keeps to its title. */
function askText(block: Extract<MessageBlock, { kind: "ask" }>): string {
  if (!isQuestionAskBlock(block)) return block.text;
  const options = (block.actions ?? [])
    .filter((action) => action.id !== AGENT_IMPORT_ASK_ACTION_ID)
    .map((action, index) => `${askOptionLetter(index)}. ${action.label}`);
  return [block.text, block.detail?.trim(), ...options].filter(Boolean).join("\n");
}

function questionOf(block: MessageBlock): string | null {
  if (
    block.kind === "ask" &&
    typeof block.text === "string" &&
    block.status !== "answered" &&
    !block.dismissed &&
    !block.expired
  )
    return askText(block);
  // A takeover reads as it does in a chat app: the reason, and that only the app can do it.
  if (block.kind === "computer") return chatAppTakeoverText(block) ?? null;
  // An integration's question waits on the person while the run itself still reads as running.
  if (openToolQuestion(block)) return block.question.message ?? "";
  if (block.kind === "choice" && !block.answerId && Array.isArray(block.options)) {
    const options = block.options.map((option) => `${option.letter}. ${option.label}`);
    return [block.question, ...options].join("\n");
  }
  return null;
}

type TaskRow = { taskId: string; status: string; botId: string; createdAt: Date; updatedAt: Date };
type ReplyRow = { id: string; blocks: unknown; createdAt?: Date };

/** What the public API says about a task: its run's state and the bot's replies. */
export function publicTaskView(task: TaskRow, replies: ReplyRow[]): PublicTask {
  const runStatus = publicTaskStatus(task.status);
  const texts: string[] = [];
  let question: string | null = null;
  for (const reply of replies) {
    for (const block of storedMessageBlocks(reply)) {
      // Older rows may hold a text block without its text.
      if (block.kind === "text" && typeof block.text === "string" && block.text.trim())
        texts.push(block.text.trim());
      question = questionOf(block) ?? question;
    }
  }
  const toolQuestion = replies
    .flatMap((reply) => storedMessageBlocks(reply))
    .some(openToolQuestion);
  const status = runStatus === "working" && toolQuestion ? "needs_input" : runStatus;
  // A new reply changes the task even when its run row does not.
  const updatedAt = [
    task.updatedAt,
    ...replies.flatMap((reply) => (reply.createdAt ? [reply.createdAt] : [])),
  ].reduce((a, b) => (b > a ? b : a));
  return {
    id: task.taskId,
    object: "task",
    bot_id: task.botId,
    status,
    output: texts.join("\n\n"),
    question: status === "needs_input" ? question : null,
    error: status === "failed" ? "The bot could not finish this task" : null,
    created_at: task.createdAt.toISOString(),
    updated_at: updatedAt.toISOString(),
  };
}

export async function readPublicTaskWithRun(
  prisma: PrismaClient | Prisma.TransactionClient,
  owner: { taskId: string; userId: string; spaceId: string },
  /** Reads only the replies written before this message seq. */
  beforeSeq?: number,
): Promise<{ task: PublicTask; run: { id: string; createdAt: Date } } | null> {
  const task = await prisma.run.findFirst({
    where: { taskId: owner.taskId, userId: owner.userId, spaceId: owner.spaceId },
    select: {
      id: true,
      taskId: true,
      status: true,
      botId: true,
      createdAt: true,
      updatedAt: true,
      bot: {
        select: {
          userId: true,
          access: true,
          members: { where: { userId: owner.userId }, select: { userId: true } },
        },
      },
    },
  });
  if (!task) return null;
  if (
    task.bot?.access === "selected" &&
    task.bot.userId !== owner.userId &&
    task.bot.members.length === 0 &&
    !(await safeIsSpaceOwner(prisma as Partial<Pick<PrismaClient, "spaceMember">>, owner))
  ) {
    return null;
  }
  // Replies are read after the run, so a run that ends between the reads shows as still working
  // with its last reply, never as ended without it. Its end event reads both again.
  const replies = await prisma.message.findMany({
    where: {
      runId: task.id,
      role: "bot",
      ...(beforeSeq === undefined ? {} : { seq: { lt: beforeSeq } }),
    },
    orderBy: { seq: "asc" },
    select: { id: true, blocks: true, createdAt: true },
  });
  return { task: publicTaskView(task, replies), run: { id: task.id, createdAt: task.createdAt } };
}

/**
 * The task as its owner sees it, or null when it is not theirs. Reads tenant rows, so the caller
 * runs it in that member's Space.
 */
export async function readPublicTask(
  prisma: PrismaClient | Prisma.TransactionClient,
  owner: { taskId: string; userId: string; spaceId: string },
  /** Reads only the replies written before this message seq. */
  beforeSeq?: number,
): Promise<PublicTask | null> {
  const result = await readPublicTaskWithRun(prisma, owner, beforeSeq);
  return result?.task ?? null;
}
