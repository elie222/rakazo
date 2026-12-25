import type { MessageBlock, PublicTask, TaskStatus } from "@rakazo/contracts";
import { pageLinksAsTitles } from "@rakazo/core";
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

/** A task follows its newest run; a task whose run is not written yet is still starting. */
export function publicTaskStatus(runStatus: string | undefined): TaskStatus {
  return (runStatus && RUN_TASK_STATUS[runStatus]) || "working";
}

/** A pending integration question still inside its deadline; past it, the answer is refused. */
function openToolQuestion(
  block: MessageBlock,
): block is Extract<MessageBlock, { kind: "tool_question" }> {
  return (
    block.kind === "tool_question" &&
    block.status === "pending" &&
    Boolean(block.question) &&
    Date.parse(block.expiresAt) > Date.now()
  );
}

function questionOf(block: MessageBlock): string | null {
  if (
    block.kind === "ask" &&
    typeof block.text === "string" &&
    block.status !== "answered" &&
    !block.dismissed &&
    !block.expired
  )
    return block.text;
  // An integration's question waits on the person while the run itself still reads as running.
  if (openToolQuestion(block)) return block.question.message ?? "";
  if (block.kind === "choice" && !block.answerId && Array.isArray(block.options)) {
    const options = block.options.map((option) => `${option.letter}. ${option.label}`);
    return [block.question, ...options].join("\n");
  }
  return null;
}

type TaskRow = { id: string; botId: string; createdAt: Date; updatedAt: Date };
type RunRow = { id?: string; status: string; updatedAt: Date };
type ReplyRow = { id: string; runId?: string | null; blocks: unknown; createdAt?: Date };

/** What the public API says about a task: its newest run's state and the bot's replies. */
export function publicTaskView(task: TaskRow, runs: RunRow[], replies: ReplyRow[]): PublicTask {
  const latest = runs.at(-1);
  const runStatus = publicTaskStatus(latest?.status);
  const texts: string[] = [];
  let question: string | null = null;
  for (const reply of replies) {
    for (const block of storedMessageBlocks(reply)) {
      // Older rows may hold a text block without its text.
      if (block.kind === "text" && typeof block.text === "string" && block.text.trim())
        texts.push(pageLinksAsTitles(block.text, null).trim());
      question = questionOf(block) ?? question;
    }
  }
  const latestReplies =
    latest?.id !== undefined ? replies.filter((reply) => reply.runId === latest.id) : replies;
  const toolQuestion = latestReplies
    .flatMap((reply) => storedMessageBlocks(reply))
    .some(openToolQuestion);
  const status = runStatus === "working" && toolQuestion ? "needs_input" : runStatus;
  // A new reply changes the task even when its run row does not.
  const updatedAt = [
    task.updatedAt,
    ...runs.map((run) => run.updatedAt),
    ...replies.flatMap((reply) => (reply.createdAt ? [reply.createdAt] : [])),
  ].reduce((a, b) => (b > a ? b : a));
  return {
    id: task.id,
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

export async function readPublicTaskWithLatestRun(
  prisma: PrismaClient | Prisma.TransactionClient,
  owner: { taskId: string; userId: string; spaceId: string },
  /** Reads only the replies written before this message seq. */
  beforeSeq?: number,
): Promise<{ task: PublicTask; latestRun: { id: string; createdAt: Date } | null } | null> {
  const task = await prisma.task.findFirst({
    where: { id: owner.taskId, userId: owner.userId, spaceId: owner.spaceId },
    select: {
      id: true,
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
      runs: {
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, status: true, createdAt: true, updatedAt: true },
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
      runId: { in: task.runs.map((run) => run.id) },
      role: "bot",
      ...(beforeSeq === undefined ? {} : { seq: { lt: beforeSeq } }),
    },
    orderBy: { seq: "asc" },
    select: { id: true, runId: true, blocks: true, createdAt: true },
  });
  const latest = task.runs.at(-1);
  return {
    task: publicTaskView(task, task.runs, replies),
    latestRun: latest ? { id: latest.id, createdAt: latest.createdAt } : null,
  };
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
  const result = await readPublicTaskWithLatestRun(prisma, owner, beforeSeq);
  return result?.task ?? null;
}
