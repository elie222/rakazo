import type { JobPublisher, MessagingInboundAction, MessagingSurface } from "@rakazo/adapter-kit";
import { wakeRun } from "@rakazo/adapters";
import type { MessageBlock } from "@rakazo/contracts";
import {
  ClientError,
  chatAppAskButtons,
  deadlineSignal,
  resolveAskChoice,
  toolQuestionButtons,
  toolQuestionChatText,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  accountDeactivated,
  answerToolQuestion,
  ownerSenderAddresses,
  spacePaused,
  storedMessageBlocks,
} from "@rakazo/db";

/** How long a chat app has to show the answer on the clicked message. */
const ANSWER_ACTION_TIMEOUT_MS = 10_000;

const NO_LONGER_WAITING = "This request is no longer waiting for an answer.";

type Deps = {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "answerRunInput" | "notify">;
  jobs: Pick<JobPublisher, "enqueue">;
  messaging: Pick<MessagingSurface, "answerAction">;
};

type ClickedMessage = {
  id: string;
  threadId: string;
  runId: string;
  spaceId: string;
  /** A paused space takes no answers in the app either. */
  paused: boolean;
};

/**
 * Answers a request from its button in a chat app as its card in the app would: an approval, the
 * bot's question, or a tool's question. Only the run's owner can, and the clicked message then
 * shows the answer instead of its buttons. Anyone else who clicks is told so, and the buttons stay
 * for the owner.
 */
export async function answerMessagingButton(
  deps: Deps,
  action: MessagingInboundAction,
): Promise<void> {
  const reply = async (body: string, replace: boolean) => {
    await deps.messaging.answerAction?.(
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
  };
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
  if (!message?.runId || !run || !owner) {
    await reply("Only the bot's owner can answer this request.", false);
    return;
  }
  const clicked = {
    id: message.id,
    threadId: message.threadId,
    runId: message.runId,
    spaceId: message.thread.spaceId,
    paused: await spacePaused(deps.prisma, message.thread.spaceId),
  };
  const block = storedMessageBlocks(message).find(
    (entry) => entry.kind === "ask" || entry.kind === "tool_question",
  );
  if (block?.kind === "ask") await answerAsk(deps, action, clicked, run.userId, block, reply);
  if (block?.kind === "tool_question")
    await answerToolQuestionButton(deps, action, clicked, run.userId, block, reply);
}

/** The bot's approval or question, answered by its run's user and the run woken. */
async function answerAsk(
  deps: Deps,
  action: MessagingInboundAction,
  message: ClickedMessage,
  userId: string,
  ask: Extract<MessageBlock, { kind: "ask" }>,
  reply: (body: string, replace: boolean) => Promise<void>,
) {
  if (!chatAppAskButtons(ask).some((button) => button.id === action.actionId)) {
    await reply("Answer this request in the app.", false);
    return;
  }
  let answered = false;
  if (ask.status !== "answered" && !message.paused) {
    try {
      answered = await deps.events.answerRunInput({
        spaceId: message.spaceId,
        threadId: message.threadId,
        runId: message.runId,
        messageId: message.id,
        answeredByUserId: userId,
        answer: action.actionId,
      });
    } catch (error) {
      // Another answer won the race; the card below shows that one.
      if (!(error instanceof ClientError && error.code === "CONFLICT")) throw error;
    }
  }
  if (answered) await wakeRun(deps.jobs, message.runId);
  // The answer as saved, since an answer elsewhere may have come first.
  const saved = await deps.prisma.message.findUnique({
    where: { id: message.id },
    select: { id: true, blocks: true },
  });
  const current = saved && storedMessageBlocks(saved).find((entry) => entry.kind === "ask");
  const shown =
    // An approval that expired unanswered is saved as Deny, but nobody chose it.
    current?.kind === "ask" && current.status === "answered" && !current.expired
      ? (resolveAskChoice(current.answer ?? "", current.actions)?.label ?? "")
      : undefined;
  await reply(
    [
      ask.text.trim(),
      // A typed answer is not repeated: it may be meant for the owner alone.
      shown ? `Answered: ${shown}` : shown === "" ? "Answered." : NO_LONGER_WAITING,
    ].join("\n"),
    true,
  );
}

/**
 * A tool's question, answered as its card in the app answers it; the call waiting on it hears
 * the answer through the thread's events.
 */
async function answerToolQuestionButton(
  deps: Deps,
  action: MessagingInboundAction,
  message: ClickedMessage,
  userId: string,
  block: Extract<MessageBlock, { kind: "tool_question" }>,
  reply: (body: string, replace: boolean) => Promise<void>,
) {
  const button = toolQuestionButtons(block.question)?.find(({ id }) => id === action.actionId);
  if (!button) {
    await reply("Answer this request in the app.", false);
    return;
  }
  let answered = false;
  if (!message.paused) {
    try {
      const committed = await answerToolQuestion(deps.prisma, {
        spaceId: message.spaceId,
        threadId: message.threadId,
        messageId: message.id,
        userId,
        ...button.answer,
      });
      answered = true;
      if (committed) await deps.events.notify(committed.threadId, committed.seq);
    } catch (error) {
      // Answered elsewhere first, or no longer open: the card below says which.
      if (!(error instanceof ClientError && error.code === "CONFLICT")) throw error;
    }
  }
  const saved = answered
    ? undefined
    : await deps.prisma.message.findUnique({
        where: { id: message.id },
        select: { id: true, blocks: true },
      });
  const current =
    saved && storedMessageBlocks(saved).find((entry) => entry.kind === "tool_question");
  // Values sent from the app are sealed to the call, so the card says only that it was answered.
  const elsewhere =
    current?.kind === "tool_question" &&
    (current.status === "accepted" || current.status === "declined");
  await reply(
    [
      toolQuestionChatText(block.question),
      answered ? `Answered: ${button.label}` : elsewhere ? "Answered." : NO_LONGER_WAITING,
    ].join("\n"),
    true,
  );
}
