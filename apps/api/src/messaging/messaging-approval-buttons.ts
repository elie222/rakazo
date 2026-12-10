import type { JobPublisher, MessagingInboundAction, MessagingSurface } from "@rakazo/adapter-kit";
import { wakeRun } from "@rakazo/adapters";
import { deadlineSignal, isApprovalAskBlock } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { accountDeactivated, ownerSenderAddresses, storedMessageBlocks } from "@rakazo/db";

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
        select: { userId: true, botId: true },
      })
    : null;
  const owner =
    run &&
    (
      await ownerSenderAddresses(deps.prisma, {
        provider: action.provider,
        workspaceId: action.workspaceId,
        userId: run.userId,
        botId: run.botId,
        addresses: [action.from],
      })
    ).has(action.from) &&
    !(await accountDeactivated(deps.prisma, run.userId));
  if (!message || !run || !owner) {
    await reply("Only the bot's owner can answer this request.", false);
    return;
  }
  const ask = storedMessageBlocks(message).find(
    (block) => block.kind === "ask" && isApprovalAskBlock(block),
  );
  if (ask?.kind !== "ask") return;
  const label = (answer: string | undefined) =>
    ask.actions?.find((choice) => choice.id === answer)?.label;
  const answered =
    ask.status !== "answered" &&
    label(action.actionId) !== undefined &&
    (await deps.events.answerRunInput({
      spaceId: message.thread.spaceId,
      threadId: message.threadId,
      runId: message.runId!,
      messageId: message.id,
      answeredByUserId: run.userId,
      answer: action.actionId,
    }));
  if (answered) await wakeRun(deps.jobs, message.runId!);
  const shown = answered ? label(action.actionId) : ask.status === "answered" && label(ask.answer);
  await reply(
    [
      ask.text.trim(),
      shown ? `Answered: ${shown}` : "This request is no longer waiting for an answer.",
    ].join("\n"),
    true,
  );
}
