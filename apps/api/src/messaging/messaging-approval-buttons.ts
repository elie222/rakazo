import type { JobPublisher, MessagingInboundAction, MessagingSurface } from "@rakazo/adapter-kit";
import { wakeRun } from "@rakazo/adapters";
import {
  CHAT_APP_APPROVAL_ANSWERS,
  ClientError,
  deadlineSignal,
  isApprovalAskBlock,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  accountDeactivated,
  ownerSenderAddresses,
  spacePaused,
  storedMessageBlocks,
} from "@rakazo/db";

/** How long a chat app has to show the answer on the clicked message. */
const ANSWER_ACTION_TIMEOUT_MS = 10_000;

/**
 * Answers an approval from its button in a chat app as its card in the app would: only the run's
 * owner can, and the clicked message then shows the answer instead of its buttons. Anyone else
 * who clicks is told so, and the buttons stay for the owner.
 */
export async function answerApprovalButton(
  deps: {
    prisma: PrismaClient;
    events: Pick<ThreadEvents, "answerRunInput">;
    jobs: Pick<JobPublisher, "enqueue">;
    messaging: Pick<MessagingSurface, "answerAction">;
  },
  action: MessagingInboundAction,
): Promise<void> {
  const reply = (body: string, replace: boolean) =>
    deps.messaging.answerAction?.(
      action,
      { body, replace },
      {
        operationId: `messaging.action:${action.handle}`,
        traceId: `messaging.action:${action.handle}`,
        spaceId: "",
        userId: "",
        signal: deadlineSignal(ANSWER_ACTION_TIMEOUT_MS),
      },
    );
  const message = await deps.prisma.message.findFirst({
    where: { id: action.value, role: "bot", runId: { not: null } },
    select: {
      id: true,
      blocks: true,
      threadId: true,
      runId: true,
      thread: { select: { spaceId: true } },
    },
  });
  const run = message?.runId
    ? await deps.prisma.run.findUnique({
        where: { id: message.runId },
        select: { userId: true },
      })
    : null;
  const owner =
    run &&
    (
      await ownerSenderAddresses(deps.prisma, {
        provider: action.provider,
        workspaceId: action.workspaceId,
        // The installer owns any bot of theirs a channel is assigned to, not only the default.
        userId: run.userId,
        addresses: [action.from],
      })
    ).has(action.from) &&
    !(await accountDeactivated(deps.prisma, run.userId));
  if (!message || !run || !owner) {
    await reply("Only the bot's owner can answer this request.", false);
    return;
  }
  const approval = (stored: { id: string; blocks: unknown }) =>
    storedMessageBlocks(stored).find((block) => block.kind === "ask" && isApprovalAskBlock(block));
  const ask = approval(message);
  if (ask?.kind !== "ask") return;
  if (!CHAT_APP_APPROVAL_ANSWERS.includes(action.actionId)) {
    await reply("Answer this request in the app.", false);
    return;
  }
  let answered = false;
  if (
    ask.status !== "answered" &&
    ask.actions?.some((choice) => choice.id === action.actionId) &&
    // A paused space takes no answers in the app either.
    !(await spacePaused(deps.prisma, message.thread.spaceId))
  ) {
    try {
      answered = await deps.events.answerRunInput({
        spaceId: message.thread.spaceId,
        threadId: message.threadId,
        runId: message.runId!,
        messageId: message.id,
        answeredByUserId: run.userId,
        answer: action.actionId,
      });
    } catch (error) {
      // Another answer won the race; the card below shows that one.
      if (!(error instanceof ClientError && error.code === "CONFLICT")) throw error;
    }
  }
  if (answered) await wakeRun(deps.jobs, message.runId!);
  // The answer as saved, since an answer elsewhere may have come first.
  const saved = await deps.prisma.message.findUnique({
    where: { id: message.id },
    select: { id: true, blocks: true },
  });
  const current = saved ? approval(saved) : undefined;
  const shown =
    // An approval that expired unanswered is saved as Deny, but nobody chose it.
    current?.kind === "ask" && current.status === "answered" && !current.expired
      ? current.actions?.find((choice) => choice.id === current.answer)?.label
      : undefined;
  await reply(
    [
      ask.text.trim(),
      shown ? `Answered: ${shown}` : "This request is no longer waiting for an answer.",
    ].join("\n"),
    true,
  );
}
